import { describe, it } from 'node:test';
import assert from 'node:assert';
import { CATALOG, langFrom, localize, localizeBody, msg, type MsgKey } from '../../src/i18n.ts';
import { TOOL_CATALOG } from '../../src/runner/tool-catalog.ts';
import { GitHubCredentialMissingError, AzureDevOpsCredentialMissingError, UnmergedBranchError } from '../../src/core/orchestrator.ts';

describe('langFrom', () => {
  it('Spanish only when the first preference is Spanish; English otherwise and by default', () => {
    assert.strictEqual(langFrom(undefined), 'en');
    assert.strictEqual(langFrom(''), 'en');
    assert.strictEqual(langFrom('es'), 'es');
    assert.strictEqual(langFrom('es-ES'), 'es');
    assert.strictEqual(langFrom('ES-419'), 'es');
    assert.strictEqual(langFrom('es-ES,es;q=0.9,en;q=0.8'), 'es');
    assert.strictEqual(langFrom('en'), 'en');
    assert.strictEqual(langFrom('en-US,es;q=0.9'), 'en');
    assert.strictEqual(langFrom('fr'), 'en');
    assert.strictEqual(langFrom('*'), 'en');
    assert.strictEqual(langFrom('en;q=0.5, es;q=0.8'), 'es', 'by q-value, not order');
    assert.strictEqual(langFrom('es;q=0, en'), 'en', 'q=0 means «not this one»');
    assert.strictEqual(langFrom('estonian'), 'en', 'a tag that only starts with «es»');
    assert.strictEqual(langFrom(['es', 'en']), 'es');
  });
});

describe('msg', () => {
  it('renders a key in each language with its variables', () => {
    assert.strictEqual(msg('en', 'run.not_found_id', { id: 'r1' }), "Run 'r1' not found");
    assert.strictEqual(msg('es', 'run.not_found_id', { id: 'r1' }), "No existe el run 'r1'");
    assert.strictEqual(msg('es', 'rebuild.preparing'), 'Preparando el build…');
    assert.strictEqual(msg('en', 'rebuild.preparing'), 'Preparing the build…');
    assert.strictEqual(msg('en', 'setup.provider_http', { status: 503 }), 'the provider answered HTTP 503');
    assert.strictEqual(msg('en', 'run.not_found_id'), "Run '{id}' not found", 'a missing variable stays visible');
  });

  it('every entry has both languages with the same variables', () => {
    const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const [key, entry] of Object.entries(CATALOG)) {
      assert.ok(entry.en && entry.es, key);
      assert.deepStrictEqual(vars(entry.en), vars(entry.es), key);
    }
  });

  it('the tool groups with words to translate have them in the catalog', () => {
    for (const g of TOOL_CATALOG) {
      const label = `tool.${g.id}.label`;
      if (label in CATALOG) assert.strictEqual(CATALOG[label as MsgKey].es, g.label, label);
      const description = `tool.${g.id}.description`;
      if (description in CATALOG) assert.strictEqual(CATALOG[description as MsgKey].es, g.description, description);
    }
  });
});

describe('localize', () => {
  it('re-renders a text the core produced, from either language', () => {
    assert.strictEqual(localize('en', 'Imagen lista'), 'Image ready');
    assert.strictEqual(localize('es', 'Image ready'), 'Imagen lista');
    assert.strictEqual(localize('es', "Run 'abc' not found"), "No existe el run 'abc'");
    assert.strictEqual(localize('en', "No existe el run 'abc'"), "Run 'abc' not found");
    assert.strictEqual(localize('en', 'El modo loop solo está disponible en tickets de hub o sin contenedor'), 'Loop mode is only available on hub tickets or Dockerless tickets');
    assert.strictEqual(localize('es', "Invalid agent 'x'. Supported agents are: pi, claude"), "Agente no válido 'x'. Los agentes admitidos son: pi, claude");
  });

  it('the errors the core throws are catalog texts', () => {
    assert.match(localize('en', new GitHubCredentialMissingError().message), /^No GitHub credential: connect it in Settings/);
    assert.match(localize('en', new AzureDevOpsCredentialMissingError().message), /^No Azure DevOps credential/);
    assert.strictEqual(localize('es', new UnmergedBranchError('o/r', 'feat/x', 'main').message), "La rama remota 'feat/x' de 'o/r' no está mergeada en 'main'");
  });

  it('translates variables that are catalog texts too', () => {
    assert.strictEqual(
      localize('en', 'No se puede relanzar con claude: sin credenciales: configúralo en Ajustes'),
      'Cannot relaunch with claude: no credentials: set it up in Settings'
    );
  });

  it('leaves unknown texts, codes and non-strings as they are', () => {
    assert.strictEqual(localize('en', 'github_not_configured'), 'github_not_configured');
    assert.strictEqual(localize('es', 'docker: something odd happened'), 'docker: something odd happened');
    assert.strictEqual(localize('es', ''), '');
    assert.strictEqual(localize('es', null), null);
  });

  it('never touches the texts Bond\'s mods parse with Spanish regexes (stuck, budget, resume, wait)', () => {
    // bond-agents/model.js: /^([a-z][a-z0-9_-]{0,31}): (contexto lleno|presupuesto agotado)/,
    // /se restablece a las ([^()]+?)\s*[()]/, /Se reanudará a las/, /^\s*esperando respuesta\s*:?/i.
    const parsed = [
      'kevin: contexto lleno (126K de 131K), la compactación no puede liberar sitio. Relánzalo con resumen.',
      'kevin: presupuesto agotado (se restablece a las 3pm). Relánzalo con resumen con otro agente.',
      'kevin: presupuesto agotado (se restablece a las 3pm). Se reanudará a las 15:00.',
      'presupuesto agotado',
      'se restablece a las 3pm',
      'esperando respuesta: ¿sigo?',
      'blocked',
      'waiting',
    ];
    for (const text of parsed) {
      for (const lang of ['en', 'es'] as const) {
        assert.strictEqual(localize(lang, text), text, text);
        assert.deepStrictEqual(localizeBody(lang, { error: text, detail: text, message: text }), { error: text, detail: text, message: text });
      }
    }
  });

  it('localizeBody: only the human text fields of an object answer', () => {
    const body = { error: 'source_invalid', detail: 'No es la URL de una PR ni de una rama de GitHub o Azure Repos', title: 'Imagen lista' };
    assert.deepStrictEqual(localizeBody('en', body), { error: 'source_invalid', detail: 'Not the URL of a GitHub or Azure Repos PR or branch', title: 'Imagen lista' });
    const list = [{ error: 'Imagen lista' }];
    assert.strictEqual(localizeBody('en', list), list, 'arrays as they are');
    assert.strictEqual(localizeBody('es', body).detail, body.detail);
  });
});
