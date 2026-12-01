/**
 * Headless 512x60 PTY runner inside the login container (`python3`), used when `tmux` is not
 * installed on the host (e.g. macOS in issue #10: `spawn tmux ENOENT`).
 *
 * Keeps the screen in `<dir>/screen.txt` (updated atomically) and reads keystrokes from
 * `<dir>/in.fifo` (fed via `docker exec -i` stdin so OAuth codes never appear in argv).
 */

export const CONTAINER_PTY_SCRIPT = `
import fcntl, os, pty, re, select, signal, struct, subprocess, sys, termios, threading, time

d = sys.argv[1]
cmd = sys.argv[2]
ROWS, COLS = 60, 512
os.makedirs(d, mode=0o700, exist_ok=True)
with open(os.path.join(d, 'pid'), 'w') as f:
    f.write(str(os.getpid()))

fifo_path = os.path.join(d, 'in.fifo')
if not os.path.exists(fifo_path):
    os.mkfifo(fifo_path, 0o600)

screen_path = os.path.join(d, 'screen.txt')
grid = [[' '] * COLS for _ in range(ROWS)]
history = []
cur_r, cur_c = 0, 0
dirty = False

def scroll_up():
    global cur_r
    history.append(''.join(grid[0]).rstrip())
    if len(history) > 1000:
        del history[:-1000]
    grid.pop(0)
    grid.append([' '] * COLS)

def render_screen():
    lines = history + [''.join(row).rstrip() for row in grid]
    while lines and not lines[-1]:
        lines.pop()
    tmp = screen_path + '.tmp'
    with open(tmp, 'w', encoding='utf-8', errors='replace') as f:
        f.write('\\n'.join(lines) + ('\\n' if lines else ''))
    os.replace(tmp, screen_path)

CSI_RE = re.compile(r'\\x1b\\[([0-9;?]*?)([A-Za-z])')
OSC_RE = re.compile(r'\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)')

def feed(text):
    global cur_r, cur_c, dirty
    text = OSC_RE.sub('', text)
    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if ch == '\\x1b':
            if i + 1 < n and text[i + 1] == '[':
                m = CSI_RE.match(text, i)
                if m:
                    params_raw, cmd_ch = m.group(1), m.group(2)
                    nums = [int(x) for x in params_raw.lstrip('?').split(';') if x.isdigit()]
                    p1 = nums[0] if len(nums) >= 1 else None
                    p2 = nums[1] if len(nums) >= 2 else None
                    if cmd_ch in ('H', 'f'):
                        cur_r = max(0, min(ROWS - 1, (p1 or 1) - 1))
                        cur_c = max(0, min(COLS - 1, (p2 or 1) - 1))
                    elif cmd_ch == 'A':
                        cur_r = max(0, cur_r - (p1 or 1))
                    elif cmd_ch == 'B':
                        cur_r = min(ROWS - 1, cur_r + (p1 or 1))
                    elif cmd_ch == 'C':
                        cur_c = min(COLS - 1, cur_c + (p1 or 1))
                    elif cmd_ch == 'D':
                        cur_c = max(0, cur_c - (p1 or 1))
                    elif cmd_ch == 'J':
                        mode = p1 or 0
                        if mode in (2, 3):
                            for r in range(ROWS):
                                grid[r] = [' '] * COLS
                            cur_r, cur_c = 0, 0
                        elif mode == 0:
                            for c in range(cur_c, COLS):
                                grid[cur_r][c] = ' '
                            for r in range(cur_r + 1, ROWS):
                                grid[r] = [' '] * COLS
                    elif cmd_ch == 'K':
                        mode = p1 or 0
                        if mode == 0:
                            for c in range(cur_c, COLS):
                                grid[cur_r][c] = ' '
                        elif mode == 1:
                            for c in range(0, cur_c + 1):
                                grid[cur_r][c] = ' '
                        elif mode == 2:
                            grid[cur_r] = [' '] * COLS
                    i = m.end()
                    dirty = True
                    continue
            i += 2 if i + 1 < n else 1
            continue
        if ch == '\\r':
            cur_c = 0
        elif ch == '\\n':
            if cur_r == ROWS - 1:
                scroll_up()
            else:
                cur_r += 1
            cur_c = 0
        elif ch == '\\b':
            cur_c = max(0, cur_c - 1)
        elif ch == '\\t':
            cur_c = min(COLS - 1, (cur_c + 8) & ~7)
        elif ord(ch) >= 32:
            if cur_c >= COLS:
                if cur_r == ROWS - 1:
                    scroll_up()
                else:
                    cur_r += 1
                cur_c = 0
            grid[cur_r][cur_c] = ch
            cur_c += 1
        dirty = True
        i += 1

master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', ROWS, COLS, 0, 0))

def preexec():
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)

proc = subprocess.Popen(
    ['sh', '-c', cmd],
    stdin=slave, stdout=slave, stderr=slave,
    close_fds=True, preexec_fn=preexec,
    env={**os.environ, 'TERM': 'xterm-256color', 'COLUMNS': str(COLS), 'LINES': str(ROWS)},
)
os.close(slave)

stop_flag = False
def fifo_reader():
    while not stop_flag:
        try:
            with open(fifo_path, 'rb') as f:
                while not stop_flag:
                    chunk = f.read(4096)
                    if not chunk:
                        break
                    try:
                        os.write(master, chunk)
                    except OSError:
                        return
        except OSError:
            time.sleep(0.05)

t = threading.Thread(target=fifo_reader, daemon=True)
t.start()

def on_term(_sig, _frame):
    global stop_flag
    stop_flag = True
    try:
        proc.terminate()
    except Exception:
        pass
    sys.exit(0)

signal.signal(signal.SIGTERM, on_term)

buf = b''
last_flush = 0.0
render_screen()
while True:
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            data = os.read(master, 65536)
        except OSError:
            data = b''
        if not data:
            break
        buf += data
        text = buf.decode('utf-8', errors='ignore')
        # Keep any trailing incomplete UTF-8 bytes for next read
        consumed = len(text.encode('utf-8', errors='ignore'))
        buf = buf[consumed:]
        if text:
            feed(text)
    now = time.monotonic()
    if dirty and (now - last_flush >= 0.08 or not r):
        render_screen()
        dirty = False
        last_flush = now
    if proc.poll() is not None and not r:
        break

if buf:
    feed(buf.decode('utf-8', errors='replace'))
render_screen()
os.close(master)
# remain-on-exit equivalent: keep process alive until killed so captureTmuxPane can read errors
while not stop_flag:
    time.sleep(1)
`;

export function mapKeyToPtyBytes(keys: string, literal = false): string {
  if (literal) return keys;
  switch (keys) {
    case 'Escape':
      return '\x1b';
    case 'Enter':
      return '\r';
    case 'Down':
      return '\x1b[B';
    case 'Up':
      return '\x1b[A';
    case 'Left':
      return '\x1b[D';
    case 'Right':
      return '\x1b[C';
    case 'Space':
      return ' ';
    case 'Tab':
      return '\t';
    case 'BSpace':
      return '\x7f';
    default:
      return keys;
  }
}
