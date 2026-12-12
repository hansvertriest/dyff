import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildBaseIndex, buildModel, codebaseView, linkDesign, modelCheck, parseDesign, readDesign, buildOverlay, embedSection, LiveSession, markdownReport, merge, mermaidModuleMap, modelDiff, modelDiffWithoutSymbols, modelWithoutSymbols, parseUnifiedDiff, query, queryMarkdown, reach, reachGraph, readReviewInput, rebase, removeWorktreeRefs, reverseApply, reviewsMarkdown, serve, sliceHunks, standaloneHtml, worktreeId } from '../dist/index.js';

const fixture = fileURLToPath(new URL('./fixtures/nest-app/', import.meta.url));
const vueFixture = fileURLToPath(new URL('./fixtures/vue-app/', import.meta.url));
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=dyffle', '-c', 'user.email=dyffle@example.com', ...args], { cwd, encoding: 'utf8' });

describe('diff', () => {
  const diff = [
    'diff --git a/a.ts b/a.ts',
    'index 1..2 100644',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1,4 +1,4 @@',
    ' line1',
    '-line2',
    '+line2 changed',
    ' line3',
    ' line4',
    '@@ -9,2 +9,3 @@ class X {',
    ' line9',
    '+inserted',
    ' line10',
    '',
  ].join('\n');

  it('parses files, hunks and line numbers', () => {
    const [f] = parseUnifiedDiff(diff);
    assert.equal(f.path, 'a.ts');
    assert.equal(f.status, 'modified');
    assert.equal(f.hunks.length, 2);
    assert.deepEqual([f.additions, f.deletions], [2, 1]);
    assert.deepEqual(f.hunks[1].lines.map((l) => [l.t, l.o, l.n]), [
      [' ', 9, 9],
      ['+', undefined, 10],
      [' ', 10, 11],
    ]);
  });

  it('rebuilds the base side by reverse-applying hunks', () => {
    const [f] = parseUnifiedDiff(diff);
    const newText = ['line1', 'line2 changed', 'line3', 'line4', 'l5', 'l6', 'l7', 'l8', 'line9', 'inserted', 'line10', ''].join('\n');
    assert.equal(reverseApply(newText, f.hunks), ['line1', 'line2', 'line3', 'line4', 'l5', 'l6', 'l7', 'l8', 'line9', 'line10', ''].join('\n'));
    assert.equal(reverseApply('something else', f.hunks), null);
  });

  it('slices hunks to a node range', () => {
    const [f] = parseUnifiedDiff(diff);
    const sliced = sliceHunks(f.hunks, [9, 11], [9, 10]);
    assert.equal(sliced.length, 1);
    assert.deepEqual(sliced[0].lines.map((l) => l.text), ['line9', 'inserted', 'line10']);
  });
});

describe('NestJS fixture: base index, PR overlay, merge', () => {
  let dir, base, overlay, merged;
  const node = (index, id) => index.nodes.find((n) => n.id === id);

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'dyffle-'));
    cpSync(join(fixture, 'base'), dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    base = buildBaseIndex({ root: dir });

    git(dir, 'checkout', '-qb', 'feature');
    cpSync(join(fixture, 'pr'), dir, { recursive: true });
    git(dir, 'rm', '-q', 'src/orders/orders.repository.ts');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'pr');
    overlay = buildOverlay({ root: dir, baseRef: 'main' });
    merged = merge(base, overlay);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('indexes modules from @Module metadata', () => {
    const users = base.modules.find((m) => m.id === 'src/users');
    assert.equal(users.name, 'UsersModule');
    assert.deepEqual(users.providers.map((p) => p.target), ['src/users/users.service.ts#UsersService']);
    assert.deepEqual(users.imports.map((i) => [i.name, i.dynamic, i.external]), [['TypeOrmModule', 'forFeature', true]]);
    const orders = base.modules.find((m) => m.id === 'src/orders');
    assert.deepEqual(orders.imports.map((i) => i.module), ['src/users']);
    assert.deepEqual(orders.providers[1], {
      token: 'src/orders/orders.service.ts#ORDERS_REPO',
      via: 'useClass',
      target: 'src/orders/orders.repository.ts#OrdersRepository',
    });
  });

  it('resolves exact references through barrels and path aliases', () => {
    const findOne = node(base, 'src/users/users.service.ts#UsersService.findOne');
    assert.deepEqual(findOne.references, [
      'src/orders/orders.service.ts#OrdersService.createForUser', // imported via the ../users barrel
      'src/reports/reports.service.ts#ReportsService.userSummary', // imported via the @app/* alias
      'src/users/users.controller.ts#UsersController.findOne',
      'src/users/users.service.spec.ts#UsersService > finds a user', // a test case is a node of its own
    ]);
    // References that only appear in type annotations are marked as such.
    const create = node(base, 'src/orders/orders.controller.ts#OrdersController.create');
    assert.deepEqual(create.typeUses, ['src/orders/dto/create-order.dto.ts#CreateOrderDto']);
    assert.ok(create.uses.includes('src/orders/orders.service.ts#OrdersService.createForUser'));
    // Same method name in another class is not confused with UsersService.findOne.
    assert.ok(!node(base, 'src/users/users.controller.ts#UsersController.findOne').references.length);
  });

  it('records routes, the global prefix and injections', () => {
    assert.equal(base.globalPrefix, 'api');
    assert.deepEqual(node(base, 'src/orders/orders.controller.ts#OrdersController.create').route, {
      type: 'http',
      verb: 'POST',
      path: ':userId',
      fullPath: '/orders/:userId',
    });
    const injects = node(base, 'src/orders/orders.service.ts#OrdersService.constructor').injects;
    assert.equal(injects[1].kind, 'token');
    assert.equal(injects[1].target, 'src/orders/orders.repository.ts#OrdersRepository');
    assert.equal(node(base, 'src/users/users.service.ts#UsersService.constructor').injects[0].kind, 'repository');
  });

  it('names GraphQL routes after the operation, not the return type', () => {
    const route = (m) => node(base, `src/users/users.resolver.ts#UsersResolver.${m}`).route;
    assert.deepEqual(route('findAll'), { type: 'graphql', verb: 'Query', path: 'users' });
    assert.deepEqual(route('findOne'), { type: 'graphql', verb: 'Query', path: 'user' });
    assert.deepEqual(route('rename'), { type: 'graphql', verb: 'Mutation', path: 'rename' });
  });

  it('marks symbols in the overlay as added, modified and removed', () => {
    assert.equal(overlay.kind, 'overlay');
    assert.equal(node(overlay, 'src/users/users.service.ts#UsersService.findByEmail').change.status, 'added');
    const findOne = node(overlay, 'src/users/users.service.ts#UsersService.findOne');
    assert.equal(findOne.change.status, 'modified');
    assert.equal(findOne.change.signatureChanged, true);
    assert.equal(findOne.change.previousSignature, 'async (id: number)');
    assert.equal(node(overlay, 'src/users/users.service.ts#UsersService.constructor').change, undefined);
    const removed = overlay.pr.deletedSymbols.map((s) => s.id);
    assert.ok(removed.includes('src/users/users.service.ts#UsersService.findAllLegacy'));
    assert.ok(removed.includes('src/orders/orders.repository.ts#OrdersRepository'));
    assert.deepEqual(overlay.pr.deletedFiles, ['src/orders/orders.repository.ts']);
    // Only changed files are indexed.
    assert.ok(!overlay.files.some((f) => f.path === 'src/reports/reports.service.ts'));
  });

  it('gives the same overlay from a pasted diff as from git', () => {
    const diff = execFileSync('git', ['diff', 'main...feature'], { cwd: dir, encoding: 'utf8' });
    const fromDiff = buildOverlay({ root: dir, diff });
    const strip = (o) => o.nodes.map((n) => [n.id, n.change?.status, n.change?.hunks.length]);
    assert.deepEqual(strip(fromDiff), strip(overlay));
    assert.deepEqual(fromDiff.pr.deletedSymbols.map((s) => s.id), overlay.pr.deletedSymbols.map((s) => s.id));
  });

  it("gives a file's own node only the lines no symbol holds: imports and top-level code", () => {
    const changed = (hunks) => hunks.flatMap((h) => h.lines.filter((l) => l.t !== ' ').map((l) => l.t + l.text.trim()));
    const lines = changed(node(merged, 'src/users/users.service.ts').change.hunks);
    assert.deepEqual(lines, ["+import * as bcrypt from 'bcrypt';"]);
    // The method changes stay with the methods.
    assert.ok(changed(merged.files.find((f) => f.path === 'src/users/users.service.ts').change.hunks).length > lines.length);
    assert.equal(node(merged, 'src/orders/orders.service.ts').change, undefined);
  });

  it('finds references the PR broke', () => {
    // A .json import is a use of a file dyffle never indexes; it is not broken.
    assert.ok(node(merged, 'src/reports/report-labels.ts#reportTitle').uses.includes('src/reports/report-labels.json'));
    assert.deepEqual(
      merged.checks.danglingReferences.map((d) => [d.from, d.to]),
      [
        ['src/orders/orders.module.ts#OrdersModule', 'src/orders/orders.repository.ts#OrdersRepository'],
        ['src/reports/reports.service.ts#ReportsService.exportUsers', 'src/users/users.service.ts#UsersService.findAllLegacy'],
      ],
    );
  });

  it('lists callers outside the PR for changed signatures', () => {
    const sig = merged.checks.signatureChanges.find((s) => s.id.endsWith('UsersService.findOne'));
    assert.deepEqual(sig.callersOutsidePr, ['src/reports/reports.service.ts#ReportsService.userSummary', 'src/users/users.service.spec.ts#UsersService > finds a user']);
    assert.ok(sig.callersInPr.includes('src/orders/orders.service.ts#OrdersService.createForUser'));
  });

  it('detects new module dependencies and cycles', () => {
    assert.deepEqual(merged.checks.newCycles, [['src/auth', 'src/users']]);
    assert.ok(
      merged.checks.newModuleDependencies.some((e) => e.from === 'src/users' && e.to === 'src/auth' && e.via === 'module-import' && e.forwardRef),
    );
    assert.ok(merged.modules.find((m) => m.id === 'src/common' && !m.declared));
  });

  it('follows callers up to affected routes', () => {
    const routes = Object.fromEntries(merged.checks.affectedRoutes.map((r) => [`${r.route.verb} ${r.route.fullPath}`, r.chain]));
    assert.deepEqual(routes['GET /reports/users/:id'], [
      'src/users/users.service.ts#UsersService.findOne',
      'src/reports/reports.service.ts#ReportsService.userSummary',
      'src/reports/reports.controller.ts#ReportsController.user',
    ]);
    assert.ok(routes['POST /orders/:userId']);
    assert.ok(routes['POST /auth/login']);
  });

  it('reports which changed code tests reach', () => {
    const findOne = merged.checks.tests.find((t) => t.id.endsWith('UsersService.findOne'));
    assert.deepEqual(findOne.testFiles, ['src/users/users.service.spec.ts']);
    assert.deepEqual(findOne.testCases, [{ test: 'src/users/users.service.spec.ts#UsersService > finds a user', steps: 1 }]);
    assert.ok(merged.checks.untested.includes('src/users/users.service.ts#UsersService.findByEmail'));
  });

  it('reach gives the route chains and test files of an unchanged symbol', () => {
    const id = 'src/users/users.service.ts#UsersService.findOne';
    assert.equal(node(base, id).change, undefined);
    const { routes, testFiles } = reach(base, id);
    const route = routes.find((r) => r.route.fullPath === '/reports/users/:id');
    assert.equal(route.routeId, 'src/reports/reports.controller.ts#ReportsController.user');
    assert.equal(route.changed, id);
    assert.deepEqual(route.chain, [
      id,
      'src/reports/reports.service.ts#ReportsService.userSummary',
      'src/reports/reports.controller.ts#ReportsController.user',
    ]);
    assert.deepEqual(testFiles, ['src/users/users.service.spec.ts']);
  });

  it('gives every node outside test files the test cases that reach it, changed or not', () => {
    const test = 'src/users/users.service.spec.ts#UsersService > finds a user';
    assert.deepEqual(node(merged, 'src/users/users.service.ts#UsersService.findOne').testedBy, [{ test, steps: 1 }]);
    assert.deepEqual(node(merged, 'src/users/users.service.ts#UsersService').testedBy, [{ test, steps: 1 }]);
    assert.equal(node(merged, test).testedBy, undefined);
    assert.equal(node(base, 'src/users/users.service.ts#UsersService.findOne').testedBy, undefined);
    // The same as reach gives node by node.
    for (const n of merged.nodes) {
      if (n.test || n.change?.status === 'removed') continue;
      assert.deepEqual(n.testedBy ?? [], reach(merged, n.id).testCases, n.id);
    }
    assert.equal(rebase(merged).nodes.some((n) => n.testedBy), false);
  });

  it('reach works on an unchanged symbol of a merged index', () => {
    const id = 'src/reports/reports.service.ts#ReportsService.userSummary';
    assert.equal(node(merged, id).change, undefined);
    const { routes, testFiles } = reach(merged, id);
    assert.deepEqual(routes.map((r) => r.chain), [[id, 'src/reports/reports.controller.ts#ReportsController.user']]);
    assert.deepEqual(testFiles, []);
  });

  it('query: a changed symbol, with a signature change and untouched callers', () => {
    const id = 'src/users/users.service.ts#UsersService.findOne';
    const r = query(merged, 'UsersService.findOne');
    assert.deepEqual(r.node, { id, kind: 'method', file: 'src/users/users.service.ts', range: node(merged, id).range, signature: 'async (id: number, withOrders = false)' });
    assert.deepEqual(r.change, { status: 'modified', signatureChanged: true, previousSignature: 'async (id: number)' });
    assert.deepEqual(r.callers, {
      touched: ['src/orders/orders.service.ts#OrdersService.createForUser', 'src/users/users.controller.ts#UsersController.findOne'],
      untouched: ['src/reports/reports.service.ts#ReportsService.userSummary', 'src/users/users.service.spec.ts#UsersService > finds a user'],
    });
    assert.ok(r.routes.some((x) => x.route === 'GET /api/reports/users/:id' && x.chain.at(-1) === 'src/reports/reports.controller.ts#ReportsController.user'));
    assert.deepEqual(r.tests, ['src/users/users.service.spec.ts']);
    assert.deepEqual(r.broken, []);
    assert.ok(!JSON.stringify(r).includes('hunks'));
    assert.deepEqual(query(merged, id), r);
    assert.deepEqual(query(merged, id, { depth: 0 }).routes, []);
  });

  it('query: a removed symbol lists the references it broke', () => {
    const r = query(merged, 'UsersService.findAllLegacy');
    assert.deepEqual(r.change, { status: 'removed', signatureChanged: false });
    assert.deepEqual(r.broken, [{
      from: 'src/reports/reports.service.ts#ReportsService.exportUsers',
      to: 'src/users/users.service.ts#UsersService.findAllLegacy',
      file: 'src/reports/reports.service.ts',
      maybeRenamedTo: 'src/users/users.service.ts#UsersService.findByEmail',
    }]);
  });

  it('query: an unchanged symbol gets its routes and tests through reach, on a base index too', () => {
    const id = 'src/reports/reports.service.ts#ReportsService.userSummary';
    const r = query(merged, 'ReportsService.userSummary');
    assert.equal(r.change, null);
    assert.deepEqual(r.routes, [{ route: 'GET /api/reports/users/:id', chain: [id, 'src/reports/reports.controller.ts#ReportsController.user'] }]);
    assert.deepEqual(r.tests, []);
    assert.deepEqual(r.calls, ['src/users/users.service.ts#UsersService.findOne']);

    const onBase = query(base, 'UsersService.findOne');
    assert.equal(onBase.change, null);
    assert.deepEqual(onBase.tests, ['src/users/users.service.spec.ts']);
    assert.ok(onBase.routes.length);
  });

  it('query: calls leave out type-only uses', () => {
    const n = merged.nodes.find((x) => x.typeUses?.length && x.uses.length > x.typeUses.length);
    const r = query(merged, n.id);
    assert.deepEqual(r.calls, n.uses.filter((u) => !n.typeUses.includes(u)));
    for (const t of n.typeUses) assert.ok(!r.calls.includes(t));
  });

  it('query: a name that matches several nodes gives only candidates', () => {
    const r = query(merged, 'findOne');
    assert.deepEqual(Object.keys(r), ['candidates']);
    assert.deepEqual(r.candidates.map((c) => c.id), [
      'src/users/users.controller.ts#UsersController.findOne',
      'src/users/users.resolver.ts#UsersResolver.findOne',
      'src/users/users.service.ts#UsersService.findOne',
    ]);
    assert.deepEqual(r.candidates[0], { id: 'src/users/users.controller.ts#UsersController.findOne', kind: 'method', file: 'src/users/users.controller.ts' });
  });

  it('query: a class carries its members, where the routes and broken references are', () => {
    const r = query(merged, 'UsersService');
    assert.equal(r.node.kind, 'class');
    assert.deepEqual(r.routes, []);
    const legacy = r.members.find((m) => m.node.id.endsWith('.findAllLegacy'));
    assert.equal(legacy.broken.length, 1);
    assert.ok(r.members.find((m) => m.node.id.endsWith('.findOne')).routes.length);
    assert.equal(query(merged, 'UsersService.findOne').members, undefined);
  });

  it('query: a file gives its change, imports and the impact of its top-level nodes', () => {
    const path = 'src/users/users.service.ts';
    const r = query(merged, path);
    const f = merged.files.find((x) => x.path === path);
    assert.deepEqual(r.file, { path, change: { status: 'modified', additions: f.change.additions, deletions: f.change.deletions }, imports: f.imports });
    assert.deepEqual(r.symbols.map((s) => s.node.id), [path, `${path}#UsersService`]);
    const findOne = r.symbols[1].members.find((m) => m.node.id.endsWith('.findOne'));
    assert.equal(findOne.change.signatureChanged, true);
    assert.deepEqual(findOne.callers.untouched, query(merged, 'UsersService.findOne').callers.untouched);

    const gone = query(merged, 'src/orders/orders.repository.ts');
    assert.equal(gone.file.change.status, 'removed');
    assert.equal(gone.symbols[1].broken[0].from, 'src/orders/orders.module.ts#OrdersModule');

    const same = query(merged, 'src/reports/reports.service.ts');
    assert.equal(same.file.change, null);
    assert.ok(same.file.imports.length);
  });

  it('query: no target summarizes the branch from its checks', () => {
    const { summary, ...rest } = query(merged);
    assert.deepEqual(rest, {});
    const c = merged.checks;
    assert.deepEqual(summary.danglingReferences, c.danglingReferences);
    assert.deepEqual(summary.newModuleDependencies, c.newModuleDependencies);
    assert.deepEqual(summary.newCycles, c.newCycles);
    assert.deepEqual(summary.newFileCycles, c.newFileCycles);
    assert.deepEqual(summary.untested, c.untested);
    assert.deepEqual(summary.signatureChanges, [{
      id: 'src/users/users.service.ts#UsersService.findOne',
      before: 'async (id: number)',
      after: 'async (id: number, withOrders = false)',
      callersOutsidePr: ['src/reports/reports.service.ts#ReportsService.userSummary', 'src/users/users.service.spec.ts#UsersService > finds a user'],
    }]);
  });

  it('query: throws when nothing matches, and on a summary without checks', () => {
    assert.throws(() => query(merged, 'NoSuchThing'), /Nothing in the index matches "NoSuchThing"/);
    assert.throws(() => query(merged, ''), /Nothing in the index matches/);
    assert.throws(() => query(base), /needs a merged index, got a "base" index/);
  });

  describe('dyffle query', () => {
    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    const run = (...args) => spawnSync(process.execPath, [cli, 'query', ...args], { cwd: dir, encoding: 'utf8' });
    const ok = (...args) => {
      const r = run(...args);
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    const fails = (...args) => {
      const r = run(...args);
      assert.equal(r.status, 1);
      assert.equal(r.stdout, '');
      return r.stderr;
    };
    const findOne = 'src/users/users.service.ts#UsersService.findOne';
    let file;

    before(() => {
      file = join(dir, 'merged.json');
      writeFileSync(file, JSON.stringify(merged));
    });

    it('prints a node as short Markdown: callers untouched first, routes as chains', () => {
      const md = ok('UsersService.findOne', '--index', file);
      assert.equal(md, queryMarkdown(query(merged, 'UsersService.findOne')));
      assert.ok(md.startsWith(`## \`${findOne}\`\n\nmethod, lines `));
      assert.ok(md.includes('**Change:** modified, signature changed (was `async (id: number)`)'));
      assert.ok(md.indexOf('**Callers, untouched (2):**') < md.indexOf('**Callers, touched too (2):**'));
      assert.ok(md.includes('- **GET /api/reports/users/:id** via `UsersService.findOne` → `ReportsService.userSummary` → `ReportsController.user`'));
      assert.ok(md.includes('**Tests (1):**\n- `UsersService > finds a user` (direct)'));
      assert.ok(md.includes('**None:** broken references.'));
      assert.ok(!md.includes('hunks'));
    });

    it('--json prints the QueryResult, for each shape', () => {
      const same = (...target) => assert.deepEqual(JSON.parse(ok(...target, '--index', file, '--json')), query(merged, ...target));
      same('UsersService.findOne');
      same('UsersService');
      same('findOne');
      same('src/users/users.service.ts');
      same();
      assert.deepEqual(JSON.parse(ok('UsersService.findOne', '--index', file, '--json', '--depth', '0')).routes, []);
    });

    it('prints the other shapes as Markdown', () => {
      const candidates = ok('findOne', '--index', file);
      assert.ok(candidates.startsWith('**Several nodes match, query one by id (3):**\n- `src/users/users.controller.ts#UsersController.findOne` (method)\n'));

      const summary = ok('--index', file);
      assert.ok(summary.startsWith('## Branch summary\n'));
      assert.ok(summary.includes('**Broken references ('));
      assert.ok(summary.includes(`\`${findOne}\`: \`async (id: number)\` → \`async (id: number, withOrders = false)\`. Check \`src/reports/reports.service.ts#ReportsService.userSummary\``));

      const whole = ok('src/users/users.service.ts', '--index', file);
      assert.ok(whole.startsWith('## `src/users/users.service.ts`\n\n**Change:** modified, +'));
      assert.ok(whole.includes('**Imports:** '));
      assert.ok(whole.includes('### `UsersService.findOne`'));
    });

    it('keeps a class short: each member only shows what it has', () => {
      const md = ok('UsersService', '--index', file);
      assert.ok(md.includes('### `UsersService.findOne`\n\n- method, lines '));
      assert.ok(md.includes('### `UsersService.findAllLegacy`'));
      assert.ok(md.includes('- **Broken references (1):** '));
      // A class's routes are on its methods: no "none" line to say otherwise, and no empty sections.
      assert.ok(!md.includes('**None:**'));
      assert.ok(!md.includes('(0)'));
    });

    it('caps long lists and says how many are left', () => {
      const r = query(merged, 'UsersService.findOne');
      const untouched = Array.from({ length: 30 }, (_, i) => `src/a.ts#c${i}`);
      const md = queryMarkdown({ ...r, callers: { touched: [], untouched } });
      assert.ok(md.includes('**Callers, untouched (30):**\n- `src/a.ts#c0`'));
      assert.ok(md.includes('- `src/a.ts#c24`\n- …and 5 more\n'));
      assert.ok(!md.includes('c25'));
    });

    it('takes ./ and absolute paths under the root', () => {
      const path = 'src/users/users.service.ts';
      const want = ok(path, '--index', file, '--json');
      assert.equal(ok(`./${path}`, '--index', file, '--json'), want);
      assert.equal(ok(join(dir, path), '--index', file, '--json'), want);
      assert.equal(ok(join(dir, path), '--index', file, '--json', '--root', dir), want);
      assert.equal(ok(`./${findOne}`, '--index', file, '--json'), ok(findOne, '--index', file, '--json'));
      assert.equal(ok(`${join(dir, findOne)}`, '--index', file, '--json'), ok(findOne, '--index', file, '--json'));
      assert.match(fails('/somewhere/else.ts', '--index', file), /Nothing in the index matches "\/somewhere\/else\.ts"/);
    });

    it('reads .dyffle/live.json under --root when there is no --index', () => {
      const root = mkdtempSync(join(tmpdir(), 'dyffle-query-'));
      try {
        assert.match(fails('--root', root), /No index to query: .*\.dyffle\/live\.json does not exist\. Pass --index <merged\.json>, or run "dyffle watch/);
        mkdirSync(join(root, '.dyffle'));
        writeFileSync(join(root, '.dyffle', 'live.json'), JSON.stringify(merged));
        assert.equal(ok('UsersService.findOne', '--root', root), ok('UsersService.findOne', '--index', file));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('turns what query throws, and bad input, into clear errors', () => {
      assert.equal(fails('NoSuchThing', '--index', file), 'dyffle: Nothing in the index matches "NoSuchThing"\n');
      const baseFile = join(dir, 'base.json');
      writeFileSync(baseFile, JSON.stringify(base));
      assert.equal(fails('--index', baseFile), 'dyffle: A branch summary needs a merged index, got a "base" index\n');
      assert.match(fails('x', '--index', join(dir, 'nope.json')), /No index at .*nope\.json/);
      writeFileSync(join(dir, 'other.json'), '{}');
      assert.match(fails('x', '--index', join(dir, 'other.json')), /is not a dyffle index/);
      writeFileSync(join(dir, 'other.json'), '{"nodes":');
      assert.match(fails('x', '--index', join(dir, 'other.json')), /is not a dyffle index/);
      assert.match(fails('UsersService', '--index', file, '--depth', 'x'), /--depth takes a whole number/);
      assert.match(fails('a', 'b', '--index', file), /Pass one target/);

      // A target works on a base index, with a note that it can't know about changes.
      const onBase = run('UsersService.findOne', '--index', baseFile);
      assert.equal(onBase.status, 0);
      assert.match(onBase.stderr, /"base" index/);
    });

    it('says plainly when a changed file is one the indexer skips', () => {
      const withSkipped = join(dir, 'skipped.json');
      const pr = { ...merged.pr, unindexedFiles: [{ path: 'README.md', status: 'modified', additions: 3, deletions: 1, hunks: [] }] };
      writeFileSync(withSkipped, JSON.stringify({ ...merged, pr }));
      for (const target of ['README.md', './README.md']) {
        assert.equal(
          fails(target, '--index', withSkipped),
          "dyffle: README.md changed on this branch (modified, +3 −1), but dyffle doesn't index that file, so it has no symbols or callers to show.\n",
        );
      }
    });
  });

  it('keeps the base-side imports of changed files', () => {
    const file = (p) => merged.files.find((f) => f.path === p);
    const resolved = (imports) => imports.map((i) => i.resolved).filter(Boolean);
    const app = file('src/app.module.ts');
    assert.ok(resolved(app.imports).includes('src/auth/auth.module.ts'));
    assert.ok(!resolved(app.change.previousImports).includes('src/auth/auth.module.ts'));
    assert.deepEqual(file('src/orders/orders.repository.ts').change.previousImports, []);
    assert.equal(file('src/auth/auth.module.ts').change.previousImports, undefined);
    assert.equal(file('src/reports/reports.service.ts').change, undefined);
  });

  it('keeps unchanged nodes from the base and recomputes references', () => {
    const findByEmail = node(merged, 'src/users/users.service.ts#UsersService.findByEmail');
    assert.deepEqual(findByEmail.references, ['src/auth/auth.service.ts#AuthService.validateUser']);
    assert.ok(node(merged, 'src/reports/reports.controller.ts#ReportsController.users'));
    assert.equal(node(merged, 'src/users/users.service.ts#UsersService.findAllLegacy').change.status, 'removed');
  });

  it('draws a Mermaid module map with new and circular edges', () => {
    const map = mermaidModuleMap(merged);
    assert.match(map, /^```mermaid\nflowchart LR/);
    assert.match(map, /AuthModule<\/b><br\/>src\/auth · \+\d+ −0"\]:::added/);
    assert.match(map, /ReportsModule<\/b><br\/>src\/reports · uses changed code"\]:::affected/);
    assert.match(map, /-->\|forwardRef\|/);
    assert.match(map, /linkStyle \d+ stroke:#B83A33,stroke-width:2.5px/);
    assert.match(markdownReport(merged, { map: true, link: 'https://example.com/run' }), /```mermaid[\s\S]*Open the interactive PR map\]\(https:\/\/example.com\/run\)|Open the interactive PR map[\s\S]*```mermaid/);
  });

  it('embeds the report in a PR description and replaces it on later runs', () => {
    const first = embedSection('My description\n', 'report v1');
    assert.equal(first, 'My description\n\n---\n\n<!-- dyffle:start -->\nreport v1\n<!-- dyffle:end -->\n');
    const edited = first + '\nA note added later';
    assert.equal(embedSection(edited, 'report v2'), edited.replace('report v1', 'report v2'));
    assert.equal(embedSection('', 'r'), '<!-- dyffle:start -->\nr\n<!-- dyffle:end -->\n');
    // Markers mentioned inline are not section boundaries.
    const mention = 'Sits between `<!-- dyffle:start -->` / `<!-- dyffle:end -->`.';
    assert.equal(embedSection(mention, 'r'), mention + '\n\n---\n\n<!-- dyffle:start -->\nr\n<!-- dyffle:end -->\n');
    // Descriptions edited on github.com use CRLF line endings.
    const crlf = 'Intro\r\n\r\n<!-- dyffle:start -->\r\nold\r\n<!-- dyffle:end -->\r\nOutro';
    assert.equal(embedSection(crlf, 'new'), 'Intro\r\n\r\n<!-- dyffle:start -->\nnew\n<!-- dyffle:end -->\r\nOutro');
    // A section from before the rename to dyffle is replaced, not duplicated.
    const old = 'Intro\n\n<!-- dyff:start -->\nold\n<!-- dyff:end -->\nOutro';
    assert.equal(embedSection(old, 'new'), 'Intro\n\n<!-- dyffle:start -->\nnew\n<!-- dyffle:end -->\nOutro');
  });

  it('exports the viewer as one self-contained HTML file', () => {
    const html = standaloneHtml(merged);
    assert.match(html, /<script>window\.DYFFLE_DATA = \{/);
    assert.ok(!html.slice(html.indexOf('DYFFLE_DATA'), html.indexOf('</script>', html.indexOf('DYFFLE_DATA'))).includes('<'));
  });

  it('ships a viewer whose script parses, with the mechanisms lens and its toggles', async () => {
    const { Script } = await import('node:vm');
    const page = readFileSync(fileURLToPath(new URL('../viewer/index.html', import.meta.url)), 'utf8');
    const script = page.slice(page.indexOf('<script>') + 8, page.lastIndexOf('</script>'));
    assert.doesNotThrow(() => new Script(script));
    for (const id of ['showLens', 'showDesign', 'designWrap']) assert.match(page, new RegExp(`id="${id}"`));
    for (const fn of ['renderMechMap', 'renderMechanism', 'renderMechanisms', 'lensLine', 'mechRows', 'mechBox', 'mechNone', 'renderMechFile', 'stitchedFile', 'mechSpans', 'fillStitched']) assert.match(script, new RegExp(`function ${fn}\\(`));
  });

  it('stitches a mechanism\'s code from the stretches its symbols cover, JSDoc included', async () => {
    const { runInNewContext } = await import('node:vm');
    const page = readFileSync(fileURLToPath(new URL('../viewer/index.html', import.meta.url)), 'utf8');
    const src = page.slice(page.indexOf('function mechSpans('), page.indexOf('\n}\n', page.indexOf('function mechSpans(')) + 2);
    const inVm = runInNewContext(`(${src})`), mechSpans = (nodes) => JSON.parse(JSON.stringify(inVm(nodes)));
    const n = (id, kind, from, to, docStart) => ({ id, kind, range: [from, to], ...(docStart ? { docStart } : {}) });
    const spans = mechSpans([n('f', 'file', 1, 40), n('C', 'class', 10, 30, 6), n('C.a', 'method', 12, 15), n('g', 'function', 31, 33), n('h', 'function', 36, 38)]);
    // The class covers its member, the function right after it joins its stretch, the file's top is left out.
    assert.deepEqual(spans.map((s) => [s.from, s.to, s.heads.map((h) => h.id)]), [[6, 33, ['C', 'g']], [36, 38, ['h']]]);
    // A file tagged on its own is the whole file.
    assert.deepEqual(mechSpans([n('f', 'file', 1, 12)]).map((s) => [s.from, s.to]), [[1, 12]]);
  });

  it('serves several merged indexes to switch between', async () => {
    assert.match(standaloneHtml([{ label: 'a', index: merged }, { label: 'b', index: merged }]), /<script>window\.DYFFLE_LIST = \[\{"label":"a","index":\{/);
    const { server, url } = await serve([{ label: 'one', index: '{"n":1}' }, { label: 'two', index: '{"n":2}' }], { port: 0 });
    try {
      const get = async (p) => { const r = await fetch(url + p); return r.ok ? r.json() : r.status; };
      assert.deepEqual(await get('indexes.json'), ['one', 'two']);
      assert.deepEqual(await get('index.json'), { n: 1 });
      assert.deepEqual(await get('index.json?i=1'), { n: 2 });
      assert.equal(await get('index.json?i=2'), 404);
    } finally {
      server.close();
    }
  });

  it('writes a markdown report', () => {
    const md = markdownReport(merged);
    assert.match(md, /This PR breaks 2 references/);
    assert.match(md, /GET \/api\/reports\/users\/:id/);
    assert.match(md, /`src\/auth` ⇄ `src\/users`/);
  });
});

describe('reach', () => {
  const route = { verb: 'GET', path: '/x', fullPath: '/x' };
  // a <- b <- c (route) <- d (test). t uses a as a type only, and t2 (a route) uses b as a type only.
  const nodes = [
    { id: 'a', file: 'a.ts', references: ['b', 't'] },
    { id: 'b', file: 'b.ts', references: ['c', 't2'] },
    { id: 'c', file: 'c.ts', references: ['d'], route },
    { id: 'd', file: 'd.spec.ts', references: [], test: true },
    { id: 't', file: 't.ts', references: ['tr'], typeUses: ['a'] },
    { id: 'tr', file: 'tr.ts', references: [], route },
    { id: 't2', file: 't2.ts', references: [], typeUses: ['b'], route },
  ];
  const index = { nodes };
  const chains = (r) => r.routes.map((x) => x.chain.join('>'));

  it('follows a type-only reference one step from the start node, and no further', () => {
    assert.deepEqual(chains(reach(index, 'a')), ['a>b>c']);
    assert.deepEqual(chains(reach(index, 't')), ['t>tr']);
    assert.deepEqual(chains(reach(index, 'b')), ['b>c', 'b>t2']);
  });

  it('stops at the depth limit', () => {
    assert.deepEqual(reach(index, 'a', { depth: 1 }), { routes: [], testFiles: [], testCases: [] });
    assert.deepEqual(chains(reach(index, 'a', { depth: 2 })), ['a>b>c']);
    assert.deepEqual(reach(index, 'a', { depth: 2 }).testFiles, []);
    assert.deepEqual(reach(index, 'a', { depth: 3 }).testFiles, ['d.spec.ts']);
  });

  it('gives the same result with a prepared graph', () => {
    assert.deepEqual(reach(index, 'a', { graph: reachGraph(index) }), reach(index, 'a'));
  });

  it('throws on a node that is not in the index', () => {
    assert.throws(() => reach(index, 'nope'), /Unknown node "nope"/);
  });
});

describe('cycles that exist before the PR', () => {
  let dir;
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('does not report an existing cycle as new when the PR removes one of its modules', () => {
    dir = mkdtempSync(join(tmpdir(), 'dyffle-'));
    const write = (path, text) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    const feature = (name) =>
      [
        "import { Module } from '@nestjs/common';",
        "import { SharedEntity } from '../shared.entity';",
        `export const ${name}Entities = [SharedEntity];`,
        '@Module({})',
        `export class ${name}Module {}`,
        '',
      ].join('\n');
    const app = (names) =>
      [
        "import { Module } from '@nestjs/common';",
        ...names.map((n) => `import { ${n}Module } from './${n.toLowerCase()}/${n.toLowerCase()}.module';`),
        `@Module({ imports: [${names.map((n) => `${n}Module`).join(', ')}] })`,
        'export class AppModule {}',
        '',
      ].join('\n');
    cpSync(join(fixture, 'base', 'tsconfig.json'), join(dir, 'tsconfig.json'));
    write('src/shared.entity.ts', 'export class SharedEntity {}\n');
    for (const n of ['A', 'B', 'C']) write(`src/${n.toLowerCase()}/${n.toLowerCase()}.module.ts`, feature(n));
    write('src/app.module.ts', app(['A', 'B', 'C']));
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    const base = buildBaseIndex({ root: dir });

    git(dir, 'checkout', '-qb', 'feature');
    git(dir, 'rm', '-rq', 'src/c');
    write('src/app.module.ts', app(['A', 'B']));
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'pr');
    const merged = merge(base, buildOverlay({ root: dir, baseRef: 'main' }));

    assert.deepEqual(merged.checks.cycles, [['src', 'src/a', 'src/b']]);
    assert.deepEqual(merged.checks.newCycles, []);
  });
});

describe('circular file imports', () => {
  let dir;
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('finds new and existing cycles, follows renames and skips type-only imports', () => {
    dir = mkdtempSync(join(tmpdir(), 'dyffle-'));
    const write = (path, text) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    cpSync(join(fixture, 'base', 'tsconfig.json'), join(dir, 'tsconfig.json'));
    write('src/a.ts', "import { b } from './b';\nexport const a = () => b;\n");
    write('src/b.ts', "import { a } from './a';\nexport const b = () => a;\n");
    write('src/c.ts', 'export const c = 1;\n');
    write('src/d.ts', "import { c } from './c';\nexport const d = c;\n");
    write('src/e.ts', "import type { F } from './f';\nexport type E = { f?: F };\n");
    write('src/f.ts', "import { E } from './e';\nexport type F = { e?: E };\nexport const f = 1;\n");
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    const base = buildBaseIndex({ root: dir });

    git(dir, 'checkout', '-qb', 'feature');
    git(dir, 'mv', 'src/b.ts', 'src/b2.ts');
    write('src/a.ts', "import { b } from './b2';\nexport const a = () => b;\n");
    write('src/c.ts', "import { d } from './d';\nexport const c = 1;\nexport const cd = () => d;\n");
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'pr');
    const merged = merge(base, buildOverlay({ root: dir, baseRef: 'main' }));

    assert.deepEqual(merged.checks.fileCycles, [['src/a.ts', 'src/b2.ts'], ['src/c.ts', 'src/d.ts']]);
    assert.deepEqual(merged.checks.newFileCycles, [['src/c.ts', 'src/d.ts']]);
    assert.match(markdownReport(merged), /New circular file imports[\s\S]*src\/c\.ts/);
  });
});

describe('test cases', () => {
  let dir, index;
  const SPEC = [
    "import assert from 'node:assert/strict';",
    "import { Cart } from './cart';",
    '',
    "describe('Cart', () => {",
    '  let cart: Cart;',
    '  beforeEach(() => { cart = new Cart(); });',
    "  it('adds an item', async () => {",
    "    cart.add('apple', 2);",
    '    expect(cart.count()).toBe(2);',
    "    expect(cart.has('pear')).not.toBe(true);",
    '    await expect(cart.checkout()).rejects.toThrow(EmptyError);',
    '  });',
    "  describe('total', () => {",
    "    it.skip('sums prices', () => { assert.equal(cart.total(), 0); assert.ok(cart.isEmpty()); });",
    "    it.todo('applies discounts');",
    "    test('sums prices', () => {});",
    '  });',
    '});',
    '',
  ].join('\n');
  const CART = [
    'export class EmptyError extends Error {}',
    'export class Cart {',
    '  add(name: string, qty: number) {}',
    '  count() { return 2; }',
    '  has(name: string) { return false; }',
    '  total() { return 0; }',
    '  isEmpty() { return true; }',
    '  async checkout() { throw new EmptyError(); }',
    '}',
    '',
  ].join('\n');
  const tc = (id) => index.nodes.find((n) => n.id === id);

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'dyffle-'));
    writeFileSync(join(dir, 'cart.ts'), CART);
    writeFileSync(join(dir, 'cart.spec.ts'), SPEC);
    index = buildBaseIndex({ root: dir });
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('makes a node of each it and test call, with its suites in the id', () => {
    assert.deepEqual(
      index.nodes.filter((n) => n.kind === 'test').map((n) => n.id),
      [
        'cart.spec.ts#Cart > adds an item',
        'cart.spec.ts#Cart > total > sums prices',
        'cart.spec.ts#Cart > total > applies discounts',
        'cart.spec.ts#Cart > total > sums prices (2)',
      ],
    );
    const t = tc('cart.spec.ts#Cart > adds an item');
    assert.equal(t.name, 'adds an item');
    assert.equal(t.test, true);
    assert.deepEqual(t.range, [7, 12]);
  });

  it('describes the assertions in words', () => {
    assert.deepEqual(tc('cart.spec.ts#Cart > adds an item').testCase, {
      title: 'adds an item',
      suites: ['Cart'],
      expects: ['expects cart.count() to be 2', "expects cart.has('pear') not to be true", 'expects cart.checkout() to reject with EmptyError'],
    });
    assert.deepEqual(tc('cart.spec.ts#Cart > total > sums prices').testCase, {
      title: 'sums prices',
      suites: ['Cart', 'total'],
      expects: ['expects cart.total() to equal 0', 'expects cart.isEmpty()'],
      mode: 'skip',
    });
    assert.equal(tc('cart.spec.ts#Cart > total > applies discounts').testCase.mode, 'todo');
  });

  it('resolves what a test case refers to, and leaves setup to the file', () => {
    const t = tc('cart.spec.ts#Cart > adds an item');
    assert.deepEqual(t.uses, ['cart.ts#Cart.add', 'cart.ts#Cart.checkout', 'cart.ts#Cart.count', 'cart.ts#Cart.has']);
    assert.ok(tc('cart.ts#Cart.count').references.includes(t.id));
    assert.ok(tc('cart.spec.ts').uses.includes('cart.ts#Cart'));
  });

  it('shows a changed test by its description: moved, renamed, rewritten, added and removed', () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'dyffle-'));
    try {
      const spec = (body) => ["import { Cart } from './cart';", "describe('Cart', () => {", '  const cart = new Cart();', ...body, '});', ''].join('\n');
      writeFileSync(join(repoDir, 'cart.ts'), CART);
      writeFileSync(join(repoDir, 'cart.spec.ts'), spec([
        "  it('counts', () => { expect(cart.count()).toBe(2); });",
        "  it('has nothing', () => { expect(cart.has('x')).toBe(false); });",
        "  it('totals', () => { expect(cart.total()).toBe(0); });",
        "  it('is empty', () => { expect(cart.isEmpty()).toBe(true); });",
        "  it('goes away', () => { expect(1).toBe(1); });",
        "  describe('checkout', () => {",
        "    it('throws when empty', async () => { await expect(cart.checkout()).rejects.toThrow(); });",
        '  });',
      ]));
      git(repoDir, 'init', '-q', '-b', 'main');
      git(repoDir, 'add', '-A');
      git(repoDir, 'commit', '-qm', 'base');
      const base = buildBaseIndex({ root: repoDir });
      git(repoDir, 'checkout', '-qb', 'feature');
      writeFileSync(join(repoDir, 'cart.spec.ts'), spec([
        "  it('counts', () => { expect(cart.count()).toBe(2); });",
        "  it('has no pear', () => { expect(cart.has('x')).toBe(false); });",
        "  it('sums to zero', () => { expect(cart.isEmpty()).toBe(true); expect(cart.total()).toBe(0); });",
        "  it.skip('is empty', () => { expect(cart.isEmpty()).toBe(true); });",
        "  it('is new', () => { cart.add('a', 1); expect(cart.count()).toBe(3); });",
        "  describe('checkout', () => {",
        '  });',
        "  describe('paying', () => {",
        "    it('throws when empty', async () => { await expect(cart.checkout()).rejects.toThrow(); });",
        '  });',
      ]));
      git(repoDir, 'commit', '-qam', 'change');
      const merged = merge(base, buildOverlay({ root: repoDir, baseRef: 'main' }));
      const changes = Object.fromEntries(
        merged.nodes.filter((n) => n.kind === 'test' && n.change).map((n) => [n.id.slice(n.id.indexOf('#') + 1), [n.change.status, n.change.previousId?.slice(n.change.previousId.indexOf('#') + 1) ?? null]]),
      );
      assert.deepEqual(changes, {
        'Cart > has no pear': ['modified', 'Cart > has nothing'], // same assertions
        'Cart > sums to zero': ['modified', 'Cart > totals'], // same place in the suite
        'Cart > is empty': ['modified', null],
        'Cart > is new': ['added', null],
        'Cart > goes away': ['removed', null],
        'Cart > paying > throws when empty': ['modified', 'Cart > checkout > throws when empty'], // same title
      });
      const t = (id) => merged.nodes.find((n) => n.id === 'cart.spec.ts#' + id);
      assert.deepEqual(t('Cart > sums to zero').change.previousTestCase, { title: 'totals', suites: ['Cart'], expects: ['expects cart.total() to be 0'] });
      assert.deepEqual(t('Cart > sums to zero').testCase.expects, ['expects cart.isEmpty() to be true', 'expects cart.total() to be 0']);
      assert.deepEqual(t('Cart > sums to zero').change.previousUses, ['cart.ts#Cart.total']);
      assert.deepEqual(t('Cart > sums to zero').uses, ['cart.ts#Cart.isEmpty', 'cart.ts#Cart.total']);
      assert.deepEqual(t('Cart > goes away').change.previousUses, []);
      assert.deepEqual(t('Cart > has no pear').change.previousUses, ['cart.ts#Cart.has']);
      assert.equal(t('Cart > is empty').testCase.mode, 'skip');
      assert.equal(t('Cart > is empty').change.previousTestCase.mode, undefined);
      assert.deepEqual(t('Cart > paying > throws when empty').change.previousTestCase.suites, ['Cart', 'checkout']);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

describe('files with syntax errors', () => {
  it('indexes a file whose import has no string specifier', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dyffle-'));
    try {
      writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
      writeFileSync(join(dir, 'b.ts'), "import { a } from ./a';\nexport const b = a;\n");
      const index = buildBaseIndex({ root: dir });
      assert.deepEqual(index.files.map((f) => f.path), ['a.ts', 'b.ts']);
      assert.deepEqual(index.files[1].imports, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Vue fixture: single-file components and vue-router routes', () => {
  let dir, base, merged;
  const node = (index, id) => index.nodes.find((n) => n.id === id);

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'dyffle-'));
    cpSync(join(vueFixture, 'base'), dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    base = buildBaseIndex({ root: dir });

    git(dir, 'checkout', '-qb', 'feature');
    cpSync(join(vueFixture, 'pr'), dir, { recursive: true });
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'pr');
    merged = merge(base, buildOverlay({ root: dir, baseRef: 'main' }));
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('indexes script setup declarations at their line in the .vue file', () => {
    assert.deepEqual(node(base, 'src/views/OrdersView.vue#refresh').range, [7, 9]);
    assert.deepEqual(node(base, 'src/views/OrdersView.vue').range, [1, 21]);
  });

  it('query: a .vue file with no symbols keeps its callers and routes on the file node', () => {
    const r = query(merged, 'src/components/OrderRow.vue');
    assert.deepEqual(r.symbols.map((s) => s.node.id), ['src/components/OrderRow.vue']);
    assert.deepEqual(r.symbols[0].callers.untouched, ['src/views/OrderDetail.vue']);
    assert.deepEqual(r.symbols[0].callers.touched, ['src/views/OrdersView.vue']);
    assert.equal(r.symbols[0].routes.length, 2);
  });

  it('links components and functions the template uses, and imports of .vue files through aliases', () => {
    assert.deepEqual(node(base, 'src/components/OrderRow.vue').references, ['src/views/OrderDetail.vue', 'src/views/OrdersView.vue']);
    assert.deepEqual(node(base, 'src/composables/useOrders.ts#formatTotal').references, ['src/components/OrderRow.vue']);
    assert.ok(node(base, 'src/views/OrdersView.vue').uses.includes('src/views/OrdersView.vue#refresh'));
  });

  it('turns vue-router records into page routes, with nested and lazily loaded components', () => {
    const routes = base.nodes.filter((n) => n.kind === 'route').map((n) => [n.route.fullPath, n.uses]);
    assert.deepEqual(routes, [
      ['/orders', ['src/views/OrdersView.vue']],
      ['/orders/:id', ['src/views/OrderDetail.vue']],
    ]);
  });

  it("gives a .vue file's template and styles a diff of their own", () => {
    const file = merged.files.find((f) => f.path === 'src/views/OrdersView.vue');
    assert.deepEqual(
      file.change.sections.map((x) => [x.name, x.hunks.flatMap((h) => h.lines.filter((l) => l.t !== ' ').map((l) => l.t + l.text.trim()))]),
      [['template', ['-<h1>Orders</h1>', '+<h1>Your orders</h1>']]],
    );
    // The template is not the script's top-level code.
    assert.deepEqual(node(merged, 'src/views/OrdersView.vue').change.hunks, []);
  });

  it('follows changed composables and template-only changes up to the pages', () => {
    const view = node(merged, 'src/views/OrdersView.vue');
    assert.equal(view.change.status, 'modified');
    assert.equal(node(merged, 'src/views/OrdersView.vue#refresh').change, undefined);
    const sig = merged.checks.signatureChanges.find((s) => s.id === 'src/composables/useOrders.ts#formatTotal');
    assert.deepEqual(sig.callersOutsidePr, ['src/components/OrderRow.vue']);
    assert.deepEqual(
      merged.checks.affectedRoutes.map((r) => [r.route.fullPath, r.chain]),
      [
        ['/orders', ['src/views/OrdersView.vue', 'src/router/index.ts#/orders']],
        ['/orders/:id', ['src/composables/useOrders.ts#formatTotal', 'src/components/OrderRow.vue', 'src/views/OrderDetail.vue', 'src/router/index.ts#/orders/:id']],
      ],
    );
  });
});

describe('model', () => {
  let dir, base, merged, vueBase, vueMerged;
  const node = (index, id) => index.nodes.find((n) => n.id === id);
  const el = (model, id) => [...model.mechanisms, ...model.entities].find((e) => e.id === id);
  const svc = 'src/reports/reports.service.ts#ReportsService';

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'dyffle-'));
    cpSync(join(fixture, 'base'), dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    base = buildBaseIndex({ root: dir });
    git(dir, 'checkout', '-qb', 'feature');
    cpSync(join(fixture, 'pr'), dir, { recursive: true });
    git(dir, 'rm', '-q', 'src/orders/orders.repository.ts');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'pr');
    merged = merge(base, buildOverlay({ root: dir, baseRef: 'main' }));
    const vueDir = mkdtempSync(join(tmpdir(), 'dyffle-'));
    cpSync(join(vueFixture, 'base'), vueDir, { recursive: true });
    git(vueDir, 'init', '-q', '-b', 'main');
    git(vueDir, 'add', '-A');
    git(vueDir, 'commit', '-qm', 'base');
    vueBase = buildBaseIndex({ root: vueDir });
    git(vueDir, 'checkout', '-qb', 'feature');
    cpSync(join(vueFixture, 'pr'), vueDir, { recursive: true });
    git(vueDir, 'add', '-A');
    git(vueDir, 'commit', '-qm', 'pr');
    vueMerged = merge(vueBase, buildOverlay({ root: vueDir, baseRef: 'main' }));
    rmSync(vueDir, { recursive: true, force: true });
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('reads @mechanic and @entity tags with their fields onto the nodes', () => {
    assert.deepEqual(node(base, svc).model, {
      kind: 'mechanic',
      id: 'reporting',
      responsibility: 'Turn user data into reports.',
      hides: 'Which users service calls a report needs.',
      interface: 'a user id in, a summary out',
      dependsOn: ['user', 'report-labels', 'user-directory'],
      rejected: 'Each controller querying users itself, which spreads the legacy queries.',
    });
    assert.deepEqual(node(base, 'src/users/user.entity.ts#User').model, {
      kind: 'entity',
      id: 'user',
      holds: 'An account: id, email and password hash.',
      invariants: ['email is unique', 'passwordHash never leaves the server'],
    });
    assert.deepEqual(node(base, `${svc}.exportUsers`).model, { kind: 'mechanic', id: 'reporting', extraIds: ['legacy-export'] });
    assert.equal(node(base, `${svc}.userSummary`).model, undefined);
    // A block above a declaration is that declaration's, not the file's.
    assert.equal(node(base, 'src/users/user.entity.ts').model, undefined);
  });

  it("tags a file from its leading JSDoc block, in .vue <script setup> too", () => {
    assert.deepEqual(node(base, 'src/reports/report-labels.ts').model, { kind: 'mechanic', id: 'report-labels', responsibility: 'Own the titles reports are shown with.' });
    assert.deepEqual(node(vueBase, 'src/components/OrderRow.vue').model, {
      kind: 'mechanic',
      id: 'order-row',
      responsibility: 'Show one order as a row of a list.',
      dependsOn: ['order-format'],
    });
  });

  it('leaves JSDoc out of the hashes', () => {
    const plain = mkdtempSync(join(tmpdir(), 'dyffle-'));
    try {
      cpSync(join(fixture, 'base'), plain, { recursive: true });
      for (const f of ['src/reports/reports.service.ts', 'src/reports/report-labels.ts', 'src/users/user.entity.ts'])
        writeFileSync(join(plain, f), readFileSync(join(plain, f), 'utf8').replace(/^\s*\/\*\*[\s\S]*?\*\/\n/gm, '\n'));
      const untagged = buildBaseIndex({ root: plain });
 // A class's hash leaves out its members' doc comments too, so a tag on a method changes only the method.
      for (const id of [svc, `${svc}.exportUsers`, 'src/reports/report-labels.ts', 'src/users/user.entity.ts#User']) {
        assert.equal(node(untagged, id).model, undefined);
        assert.equal(node(untagged, id).hash, node(base, id).hash, id);
      }
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('builds mechanisms and entities with their home, symbols and implementations', () => {
    const m = base.model;
    assert.deepEqual(m.mechanisms.map((e) => e.id), ['report-api', 'report-labels', 'reporting']);
    assert.deepEqual(m.entities.map((e) => e.id), ['user']);
    const reporting = el(m, 'reporting');
    assert.equal(reporting.home, svc);
    assert.equal(reporting.responsibility, 'Turn user data into reports.');
    // The class tag covers its members.
    assert.deepEqual(reporting.symbols, [svc, `${svc}.constructor`, `${svc}.exportUsers`, `${svc}.userSummary`]);
    assert.deepEqual(reporting.files, ['src/reports/reports.service.ts']);
    assert.ok(reporting.implementations.includes('src/reports/reports.controller.ts#ReportsController.user'));
    assert.deepEqual(el(m, 'report-api').uses, ['reporting']);
    // The file tag covers the file's symbols.
    assert.deepEqual(el(m, 'report-labels').symbols, ['src/reports/report-labels.ts', 'src/reports/report-labels.ts#reportTitle']);
    // A second home with fields loses to the first in path order.
    const user = el(m, 'user');
    assert.equal(user.home, 'src/users/user.entity.ts#User');
    assert.equal(user.holds, 'An account: id, email and password hash.');
    assert.deepEqual(el(vueBase.model, 'order-row').implementations, ['src/views/OrderDetail.vue', 'src/views/OrdersView.vue']);
  });

  it('warns about unknown ids, conflicts, several ids and unknown dependencies', () => {
    assert.deepEqual(
      base.model.warnings.map((w) => [w.type, w.id, w.nodes]),
      [
        ['several-ids', 'reporting', [`${svc}.exportUsers`]],
        ['conflict', 'user', ['src/users/user.entity.ts#User', 'src/users/users.resolver.ts#UsersResolver.findOne']],
        ['unknown-id', 'report-api', ['src/reports/reports.controller.ts#ReportsController']],
        ['unknown-dependency', 'reporting', [svc]],
      ],
    );
    assert.match(base.model.warnings.at(-1).message, /"user-directory"/);
  });

  it('carries the model through merge and rebase, and buildModel gives the same', () => {
    assert.deepEqual(merged.model, base.model);
    assert.deepEqual(buildModel(merged), merged.model);
    assert.deepEqual(rebase(merged).model, base.model);
  });

  it('marks a tag-only change as modified, with the base-side tags and the JSDoc lines in its hunks', () => {
    const f = 'src/composables/useOrders.ts';
    const list = node(vueMerged, `${f}#useOrders`);
    assert.equal(list.change.status, 'modified');
    assert.equal(list.change.modelChanged, true);
    assert.deepEqual(list.change.previousModel, { kind: 'mechanic', id: 'order-format' });
    assert.deepEqual(list.model, { kind: 'mechanic', id: 'order-list', responsibility: 'Load the orders a view lists.' });
    const lines = (n) => n.change.hunks.flatMap((h) => h.lines.filter((l) => l.t !== ' ').map((l) => l.t + l.text));
    assert.deepEqual(lines(list), ['-/** @mechanic order-format */', '+/**', '+ * @mechanic order-list', '+ * @responsibility Load the orders a view lists.', '+ */']);
    // The doc block starts the node's diff slice; its range stays at the declaration.
    assert.equal(list.docStart, 10);
    assert.equal(list.range[0], 14);
    const order = node(vueMerged, `${f}#Order`);
    assert.equal(order.change.status, 'modified');
    assert.equal(order.change.previousModel.holds, "An order's id and total.");
    assert.deepEqual(lines(order), ["- * @holds An order's id and total.", "+ * @holds An order's id and its total in euros."]);
    // A code change keeps its tags, so it has no previousModel.
    const format = node(vueMerged, `${f}#formatTotal`).change;
    assert.equal(format.status, 'modified');
    assert.equal(format.modelChanged, undefined);
    // The file's own lines leave out the doc blocks of its declarations.
    assert.equal(node(vueMerged, f).change, undefined);
  });

  it('diffs the model: changed fields, added elements, retagged nodes and the mechanisms a change touches', () => {
    const f = 'src/composables/useOrders.ts';
    assert.deepEqual(vueMerged.modelDiff, modelDiff(vueBase, vueMerged));
    assert.deepEqual(vueMerged.modelDiff, {
      mechanisms: [
        {
          kind: 'mechanic',
          id: 'order-format',
          status: 'touched',
          counts: { added: 0, modified: 1, removed: 0 },
          symbols: { added: [], modified: [`${f}#formatTotal`], removed: [] },
          retaggedOut: [`${f}#useOrders`],
        },
        {
          kind: 'mechanic',
          id: 'order-list',
          status: 'added',
          counts: { added: 0, modified: 1, removed: 0 },
          symbols: { added: [], modified: [`${f}#useOrders`], removed: [] },
          retaggedIn: [`${f}#useOrders`],
        },
      ],
      entities: [
        {
          kind: 'entity',
          id: 'order',
          status: 'changed',
          fields: ['holds'],
          previous: { holds: "An order's id and total." },
          counts: { added: 0, modified: 1, removed: 0 },
          symbols: { added: [], modified: [`${f}#Order`], removed: [] },
        },
      ],
      retagged: [{ symbol: `${f}#useOrders`, from: 'order-format', to: 'order-list' }],
    });
    // A change that leaves the tagged code alone leaves the model diff empty.
    assert.deepEqual(merged.modelDiff, { mechanisms: [], entities: [], retagged: [] });
    assert.equal(rebase(vueMerged).modelDiff, undefined);
  });

  it('lists the mechanisms a change touches in the report', () => {
    const md = markdownReport(vueMerged);
    assert.match(md, /### Mechanisms\n\n- ⚪ `order-format` touched · ~1 symbols · 1 retagged\n- 🟢 `order-list` added · ~1 symbols · 1 retagged\n- 🟡 `order` \(entity\) changed: holds · ~1 symbols\n/);
    assert.ok(!markdownReport(merged).includes('### Mechanisms'));
  });

  it('dyffle model prints the model, and --no-symbols leaves out the code', () => {
    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    const file = join(dir, 'merged.json');
    writeFileSync(file, JSON.stringify(merged));
    const out = JSON.parse(execFileSync(process.execPath, [cli, 'model', file], { encoding: 'utf8' }));
    assert.deepEqual(out, { ...merged.model, diff: merged.modelDiff });
    // A base index has no diff.
    writeFileSync(file, JSON.stringify(base));
    assert.equal(JSON.parse(execFileSync(process.execPath, [cli, 'model', file], { encoding: 'utf8' })).diff, undefined);
    writeFileSync(file, JSON.stringify(vueMerged));
    const vue = JSON.parse(execFileSync(process.execPath, [cli, 'model', file, '--no-symbols'], { encoding: 'utf8' }));
    assert.deepEqual(vue.diff, modelDiffWithoutSymbols(vueMerged.modelDiff));
    assert.deepEqual(vue.diff.mechanisms[1], { kind: 'mechanic', id: 'order-list', status: 'added', counts: { added: 0, modified: 1, removed: 0 } });
    assert.ok(!JSON.stringify(vue).includes('src/'));
    writeFileSync(file, JSON.stringify(merged));
    const bare = JSON.parse(execFileSync(process.execPath, [cli, 'model', file, '--no-symbols'], { encoding: 'utf8' }));
    assert.deepEqual(bare, { ...modelWithoutSymbols(merged.model), diff: modelDiffWithoutSymbols(merged.modelDiff) });
    const reporting = el(bare, 'reporting');
    for (const k of ['home', 'symbols', 'files', 'implementations']) assert.equal(reporting[k], undefined, k);
    assert.equal(reporting.responsibility, 'Turn user data into reports.');
    assert.ok(bare.warnings.every((w) => w.nodes === undefined));
    assert.ok(!JSON.stringify(bare).includes('src/'));
  });

  it('dyffle html embeds the source of files with mechanic or entity code, and only those', async () => {
    const { runInNewContext } = await import('node:vm');
    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    const embedded = (html) => {
      const at = html.indexOf('<script>') + 8;
      const window = {};
      runInNewContext(html.slice(at, html.indexOf('</script>', at)), { window });
      return window;
    };
    const service = 'src/reports/reports.service.ts', untagged = 'src/orders/orders.service.ts';
    const file = join(dir, 'merged.json');
    writeFileSync(file, JSON.stringify(merged));
    const w = embedded(execFileSync(process.execPath, [cli, 'html', file], { encoding: 'utf8' }));
    assert.ok(w.DYFFLE_DATA);
    // The PR side: the merged index's working tree.
    assert.equal(w.DYFFLE_SOURCES[service], readFileSync(join(dir, service), 'utf8'));
    assert.ok(w.DYFFLE_SOURCES['src/reports/report-labels.ts']);
    assert.ok(!(untagged in w.DYFFLE_SOURCES));
    assert.deepEqual(Object.keys(w.DYFFLE_SOURCES).sort(), [...new Set([...merged.model.mechanisms, ...merged.model.entities].flatMap((e) => e.files))].sort());
    // A base index reads its commit; several indexes carry their own sources.
    const baseFile = join(dir, 'base.json');
    writeFileSync(baseFile, JSON.stringify(base));
    const list = embedded(execFileSync(process.execPath, [cli, 'html', baseFile, file], { encoding: 'utf8' })).DYFFLE_LIST;
    assert.equal(list[0].sources[service], execFileSync('git', ['show', `${base.commit}:${service}`], { cwd: dir, encoding: 'utf8' }));
    assert.equal(list[1].sources[service], w.DYFFLE_SOURCES[service]);
    assert.ok(!(untagged in list[0].sources));
  });

  it('dyffle serve embeds the same sources in the page it serves', async () => {
    const { spawn } = await import('node:child_process');
    const { runInNewContext } = await import('node:vm');
    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    const embedded = (html) => {
      const at = html.indexOf('<script>') + 8;
      const window = {};
      runInNewContext(html.slice(at, html.indexOf('</script>', at)), { window });
      return window;
    };
    const service = 'src/reports/reports.service.ts', untagged = 'src/orders/orders.service.ts';
    const file = join(dir, 'merged-serve.json');
    writeFileSync(file, JSON.stringify(merged));
    const child = spawn(process.execPath, [cli, 'serve', file, '--port', '0'], { stdio: ['ignore', 'ignore', 'pipe'] });
    try {
      const url = await new Promise((resolve, reject) => {
        let err = '';
        child.stderr.on('data', (c) => {
          err += c;
          const m = err.match(/running at (\S+)/);
          if (m) resolve(m[1]);
        });
        child.on('exit', (code) => reject(new Error(`serve exited ${code}: ${err}`)));
      });
      const w = embedded(await (await fetch(url)).text());
      assert.equal(w.DYFFLE_DATA, undefined, 'the index is still fetched from index.json');
      assert.equal(w.DYFFLE_SOURCES[service], readFileSync(join(dir, service), 'utf8'));
      assert.ok(!(untagged in w.DYFFLE_SOURCES));
    } finally {
      child.kill();
    }
    // Several indexes each carry their own, by position.
    const { server, url } = await serve([{ label: 'a', index: '{}', sources: { x: '1' } }, { label: 'b', index: '{}' }], { port: 0 });
    try {
      assert.deepEqual(JSON.parse(JSON.stringify(embedded(await (await fetch(url)).text()).DYFFLE_SOURCES_LIST)), [{ x: '1' }, {}]);
    } finally {
      server.close();
    }
  });

  const designFile = join(fixture, 'design.json');

  it('reads a design overlay and rejects a malformed one', () => {
    const design = readDesign(designFile);
    assert.equal(design.title, 'Reports by user');
    // Keys of dyffle model output that a design does not use are dropped.
    assert.deepEqual(design.entities, [{ kind: 'entity', id: 'user', holds: 'An account: id, email and password hash.' }]);
    assert.equal(design.rules[0].id, 'r1');
    assert.throws(() => parseDesign({ ...base.model }), /"source" must be "design" \(this looks like dyffle model output/);
    assert.throws(() => parseDesign({ source: 'design', mechanisms: [{ id: 'a' }, { id: 'a' }] }), /"a" is in the design twice/);
    assert.throws(() => parseDesign({ source: 'design', entities: [{ kind: 'mechanic', id: 'a' }] }), /listed under entities/);
    assert.throws(() => parseDesign({ source: 'design', mechanisms: [{ id: 'a', dependsOn: 'b' }] }), /dependsOn \("a"\) must be an array/);
    // Design ids go through the same slug as tags in the code: OrderRow is order-row.
    const slugged = parseDesign({
      source: 'design',
      mechanisms: [{ id: 'ReportLabels', dependsOn: ['User', 'user'] }],
      rules: [{ id: 'R1', text: 'x', appliesTo: ['ReportLabels'] }],
      openQuestions: [{ id: 'q', question: '?', affects: ['UserDirectory'] }],
    });
    assert.deepEqual(slugged.mechanisms[0], { kind: 'mechanic', id: 'report-labels', dependsOn: ['user'] });
    assert.deepEqual(slugged.rules[0], { id: 'R1', text: 'x', appliesTo: ['report-labels'] });
    assert.deepEqual(slugged.openQuestions[0].affects, ['user-directory']);
    assert.throws(() => parseDesign({ source: 'design', mechanisms: [{ id: 'ReportLabels' }, { id: 'report-labels' }] }), /"report-labels" is in the design twice/);
    assert.equal(linkDesign(base.model, parseDesign({ source: 'design', mechanisms: [{ id: 'Reporting' }] })).mechanisms.find((e) => e.id === 'reporting').status, 'built');
  });

  it('links the model to a design: planned, built, differs and untracked, with undeclared and unused dependencies', () => {
    const link = linkDesign(base.model, readDesign(designFile));
    assert.deepEqual(link.counts, { planned: 1, built: 2, differs: 1, untracked: 1 });
    const by = Object.fromEntries([...link.mechanisms, ...link.entities].map((e) => [e.id, e]));
    assert.deepEqual(by['user-directory'], { kind: 'mechanic', id: 'user-directory', status: 'planned' });
    // Fields the design leaves out are not specified; dependsOn is compared as a set.
    assert.equal(by.reporting.status, 'built');
    assert.deepEqual(by.reporting.unused, ['report-labels', 'user']);
    assert.equal(by.reporting.home, svc);
    assert.equal(by.user.status, 'built');
    // Text counts: a reword differs.
    assert.deepEqual(by['report-labels'].differences, [
      { field: 'responsibility', design: 'Own the titles and colours reports are shown with.', code: 'Own the titles reports are shown with.' },
    ]);
    assert.equal(by['report-api'].status, 'untracked');
    assert.deepEqual(by['report-api'].undeclared, ['reporting']);
    assert.equal(link.title, 'Reports by user');
    assert.equal(link.rules.length, 1);
    assert.equal(link.openQuestions[0].affects[0], 'user-directory');
    // A field the design sets and the code does not differs too. The element is listed by its kind in the code.
    const kind = linkDesign(base.model, parseDesign({ source: 'design', entities: [{ id: 'report-labels', holds: 'Titles.' }] }));
    assert.deepEqual(kind.mechanisms.find((e) => e.id === 'report-labels').differences, [{ field: 'kind', design: 'entity', code: 'mechanic' }, { field: 'holds', design: 'Titles.' }]);
  });

  it('shows a base index as the codebase: kind base with empty checks, no pr or modelDiff', () => {
    const view = codebaseView(buildBaseIndex({ root: dir, design: readDesign(designFile) }));
    assert.equal(view.kind, 'base');
    assert.equal(view.pr, undefined);
    assert.equal(view.modelDiff, undefined);
    assert.equal(view.checks.danglingReferences.length, 0);
    assert.ok(view.model.mechanisms.length);
    assert.equal(view.designLink.counts.planned, 1);
  });

  it('attaches the design wherever the model is set: base, merge and rebase', () => {
    const design = readDesign(designFile);
    const withDesign = buildBaseIndex({ root: dir, design });
    assert.deepEqual(withDesign.design, design);
    assert.equal(withDesign.designLink.counts.differs, 1);
    const m = merge(withDesign, buildOverlay({ root: dir, baseRef: 'main' }));
    assert.deepEqual(m.designLink, linkDesign(m.model, design));
    assert.deepEqual(rebase(m).designLink, m.designLink);
    assert.equal(merged.designLink, undefined);
    // An explicit design wins over the base's.
    const other = parseDesign({ source: 'design', mechanisms: [{ id: 'reporting' }] });
    assert.equal(merge(withDesign, buildOverlay({ root: dir, baseRef: 'main' }), { design: other }).designLink.counts.planned, 0);
  });

  it('dyffle model check reports errors and warnings and exits 1 on errors', () => {
    const check = modelCheck(base.model, readDesign(designFile));
    assert.deepEqual(
      check.problems.map((p) => [p.severity, p.type, p.id]),
      [
        ['error', 'several-ids', 'reporting'],
        ['error', 'conflict', 'user'],
        ['warning', 'unknown-id', 'report-api'],
        ['warning', 'planned-dependency', 'reporting'],
        ['warning', 'undeclared-dependency', 'report-api'],
        ['warning', 'unused-dependency', 'reporting'],
        ['warning', 'unused-dependency', 'reporting'],
        ['warning', 'untracked', 'report-api'],
        ['warning', 'differs', 'report-labels'],
        ['warning', 'unknown-reference', 'r1'],
      ],
    );
    assert.equal(check.errors, 2);
    // Without the design, the dependency on user-directory is unknown: a warning, like an unknown id.
    assert.deepEqual(modelCheck(base.model).problems.filter((p) => p.type === 'unknown-dependency').map((p) => p.severity), ['warning']);

    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    const file = join(dir, 'base.json');
    writeFileSync(file, JSON.stringify(base));
    const run = (...args) => spawnSync(process.execPath, [cli, 'model', ...args], { encoding: 'utf8', cwd: dir });
    const r = run('check', file, '--design', designFile);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^error   several-ids/);
    assert.match(r.stdout, /warning differs +"report-labels" differs from the design in responsibility\./);
    assert.match(r.stdout, /2 errors, 8 warnings\n$/);
    assert.deepEqual(JSON.parse(run('check', file, '--design', designFile, '--json').stdout), check);
    // dyffle.design.json at the root is picked up by itself, and dyffle model adds "design".
    cpSync(designFile, join(dir, 'dyffle.design.json'));
    try {
      const out = JSON.parse(run(file, '--no-symbols', '--root', dir, '-q').stdout);
      assert.equal(out.design.counts.planned, 1);
      assert.ok(!JSON.stringify(out).includes('src/'));
    } finally {
      rmSync(join(dir, 'dyffle.design.json'));
    }
    // A model without errors exits 0.
    const vueFile = join(dir, 'vue.json');
    writeFileSync(vueFile, JSON.stringify(vueBase));
    const ok = run('check', vueFile);
    assert.equal(ok.status, 0, ok.stdout);
  });

  it('marks a change to a file-level tag as a modified file with the base-side tags', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'dyffle-'));
    try {
      cpSync(join(fixture, 'base'), tmp, { recursive: true });
      git(tmp, 'init', '-q', '-b', 'main');
      git(tmp, 'add', '-A');
      git(tmp, 'commit', '-qm', 'base');
      const b = buildBaseIndex({ root: tmp });
      const f = 'src/reports/report-labels.ts';
      writeFileSync(join(tmp, f), readFileSync(join(tmp, f), 'utf8').replace('Own the titles', 'Own the titles and colours'));
      const m = merge(b, buildOverlay({ root: tmp, baseRef: 'main' }));
      const file = node(m, f);
      assert.equal(file.change.status, 'modified');
      assert.equal(file.change.modelChanged, true);
      assert.equal(file.change.previousModel.responsibility, 'Own the titles reports are shown with.');
      assert.equal(node(m, `${f}#reportTitle`).change, undefined);
      assert.deepEqual(m.modelDiff.mechanisms.map((d) => [d.id, d.status, d.fields]), [['report-labels', 'changed', ['responsibility']]]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('rebase', () => {
  it('turns a merged index into a base index of the PR head', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dyffle-'));
    try {
      cpSync(join(fixture, 'base'), dir, { recursive: true });
      git(dir, 'init', '-q', '-b', 'main');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'base');
      const base = buildBaseIndex({ root: dir });
      git(dir, 'checkout', '-qb', 'feature');
      cpSync(join(fixture, 'pr'), dir, { recursive: true });
      git(dir, 'rm', '-q', 'src/orders/orders.repository.ts');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'pr');
      const merged = merge(base, buildOverlay({ root: dir, baseRef: 'main' }));
      const rebased = rebase(merged, 'abc');
      const fresh = buildBaseIndex({ root: dir });
      assert.equal(rebased.kind, 'base');
      assert.equal(rebased.commit, 'abc');
      assert.equal(rebased.pr, undefined);
      assert.equal(rebased.checks, undefined);
      assert.ok(!rebased.nodes.some((n) => n.change) && !rebased.files.some((f) => f.change));
      assert.deepEqual(rebased.files.map((f) => f.path), fresh.files.map((f) => f.path));
      assert.deepEqual(rebased.nodes.map((n) => [n.id, n.references]), fresh.nodes.map((n) => [n.id, n.references]));
      // Usable as the base of the next change.
      assert.equal(merge(rebased, buildOverlay({ root: dir, diff: '' })).checks.summary.filesChanged, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('dyffle watch', () => {
  let dir, session;
  const views = () => JSON.parse(session.views()).views;
  const at = (key) => JSON.parse(session.index(views().find((v) => v.key === key).index));
  const head = () => git(dir, 'rev-parse', 'HEAD').trim();
  let first, second;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'dyffle-'));
    cpSync(join(fixture, 'base'), dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    git(dir, 'checkout', '-qb', 'feature');
    appendFileSync(join(dir, 'src/main.ts'), '\nexport const early = 1;\n');
    git(dir, 'commit', '-qam', 'Early change');
    first = head();
    // Untracked: part of the branch and of the uncommitted changes.
    writeFileSync(join(dir, 'src/extra.ts'), 'export const extra = 2;\n');
    session = new LiveSession({ root: dir, baseRef: 'main', interval: 50 });
    await session.start();
    await session.stop();
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps a dyffle of the whole branch, of each commit and of the uncommitted changes', async () => {
    await session.tick();
    assert.deepEqual(session.labels(), ['Branch (live)', `${first.slice(0, 7)} Early change`, 'Uncommitted']);
    assert.deepEqual(views().map((v) => [v.key, v.kind, v.index]), [['live', 'branch', 0], [`commit-${first}`, 'commit', 1], ['uncommitted', 'uncommitted', 2]]);
    assert.deepEqual(at('live').pr.changedFiles.sort(), ['src/extra.ts', 'src/main.ts']);
    const commit = at(`commit-${first}`);
    assert.deepEqual(commit.pr.changedFiles, ['src/main.ts']);
    assert.equal(commit.pr.title, 'Early change');
    assert.equal(commit.pr.headCommit, first);
    assert.equal(commit.root, dir);
    assert.ok(commit.nodes.some((n) => n.id === 'src/main.ts#early' && n.change?.status === 'added'));
    const uncommitted = at('uncommitted');
    assert.deepEqual(uncommitted.pr.changedFiles, ['src/extra.ts']);
    assert.equal(uncommitted.pr.baseCommit, first);
    assert.equal(views()[1].author, 'dyffle');
    assert.deepEqual(views()[1].stats, { files: 1, additions: 2, deletions: 0, symbols: 1 });
    assert.ok(existsSync(join(dir, `.dyffle/commits/${first}.json`)));
    assert.ok(!git(dir, 'status', '--porcelain').includes('.dyffle'));
    assert.equal(git(dir, 'diff', '--cached', '--name-only'), '');
  });

  it('rebuilds the branch and uncommitted dyffles when a file changes', async () => {
    const before = session.index(0);
    await session.tick();
    assert.equal(session.index(0), before);
    const file = join(dir, 'src/orders/orders.service.ts'), text = readFileSync(file, 'utf8');
    appendFileSync(file, '\nexport function helper() {}\n');
    await session.tick();
    for (const key of ['live', 'uncommitted'])
      assert.ok(at(key).nodes.some((n) => n.id === 'src/orders/orders.service.ts#helper' && n.change?.status === 'added'), key);
    writeFileSync(file, text);
    await session.tick();
    assert.ok(!at('uncommitted').pr.changedFiles.includes('src/orders/orders.service.ts'));
  });

  it('adds a dyffle for a new commit, built from the commit and not the working tree', async () => {
    cpSync(join(fixture, 'pr/src/auth'), join(dir, 'src/auth'), { recursive: true });
    git(dir, 'add', 'src/auth');
    git(dir, 'commit', '-qm', 'Add auth');
    second = head();
    // Saved after the commit: uncommitted, so not in the commit's dyffle.
    cpSync(join(fixture, 'pr/src/users/users.service.ts'), join(dir, 'src/users/users.service.ts'));
    await session.tick();
    assert.deepEqual(session.labels().slice(1), [`${first.slice(0, 7)} Early change`, `${second.slice(0, 7)} Add auth`, 'Uncommitted']);
    const commit = at(`commit-${second}`);
    assert.ok(commit.pr.changedFiles.every((f) => f.startsWith('src/auth/')), commit.pr.changedFiles.join());
    assert.equal(commit.pr.baseCommit, first);
    assert.ok(commit.nodes.some((n) => n.id === 'src/auth/auth.service.ts#AuthService' && n.change?.status === 'added'));
    assert.deepEqual(at('uncommitted').pr.changedFiles.sort(), ['src/extra.ts', 'src/users/users.service.ts']);
    assert.ok(at('live').pr.changedFiles.includes('src/auth/auth.service.ts'));
  });

  it('drops the dyffle of a commit that left the branch', async () => {
    git(dir, 'commit', '-q', '--amend', '-m', 'Add auth module');
    const amended = head();
    await session.tick();
    assert.deepEqual(views().map((v) => v.key), ['live', `commit-${first}`, `commit-${amended}`, 'uncommitted']);
    assert.equal(views()[2].title, 'Add auth module');
    assert.ok(!existsSync(join(dir, `.dyffle/commits/${second}.json`)));
    second = amended;
  });

  it('serves the views and streams changes', async () => {
    const { server, url } = await serve(session, { port: 0 });
    try {
      assert.deepEqual((await (await fetch(url + 'views.json')).json()).views.map((v) => v.key), views().map((v) => v.key));
      assert.deepEqual(await (await fetch(url + 'indexes.json')).json(), session.labels());
      assert.equal((await fetch(url + 'feed.json')).status, 404);
      const res = await fetch(url + 'events');
      const reader = res.body.getReader();
      await reader.read();
      writeFileSync(join(dir, 'src/late.ts'), 'export const late = 3;\n');
      await session.tick();
      let text = '';
      while (!text.includes('event: views')) text += new TextDecoder().decode((await reader.read()).value);
      assert.match(text, /event: views\ndata: \{"changed":\["live","uncommitted"\]\}/);
      await reader.cancel();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('keeps reviews of the branch, the commits and the uncommitted changes, and lists them as Markdown', async () => {
    const { server, url } = await serve(session, { port: 0 });
    const key = `commit-${second}`;
    try {
      assert.deepEqual(await (await fetch(url + `review.json?key=${key}`)).json(), { key, body: '', comments: [], viewed: {} });
      assert.equal((await fetch(url + 'review.json?key=../x')).status, 404);
      assert.equal((await fetch(url + 'review.json?key=post-2')).status, 404);
      const events = await fetch(url + 'events');
      const reader = events.body.getReader();
      await reader.read();
      const comment = { id: 'a', path: 'src/auth/auth.service.ts', line: 1, side: 'RIGHT', body: 'Why?', code: 'import x;', symbol: 'src/auth/auth.service.ts#AuthService', created: 1 };
      const put = await fetch(url + `review.json?key=${key}&client=me`, { method: 'PUT', body: JSON.stringify({ body: 'Looks good', comments: [comment], viewed: { 'src/auth/auth.service.ts': 'h1' } }) });
      assert.equal(put.status, 204);
      let text = '';
      while (!text.includes('event: review')) text += new TextDecoder().decode((await reader.read()).value);
      assert.ok(text.includes(`"key":"${key}","client":"me","comments":1`));
      await reader.cancel();
      const stored = JSON.parse(readFileSync(join(dir, `.dyffle/reviews/${key}.json`), 'utf8'));
      assert.equal(stored.title, 'Add auth module');
      assert.equal(stored.headCommit, second);
      assert.deepEqual(stored.viewed, { 'src/auth/auth.service.ts': 'h1' });
      assert.equal(views().find((v) => v.key === key).comments, 1);
      // A commit that is not on the branch has no review, and bad input is refused.
      assert.equal((await fetch(url + `review.json?key=commit-${'0'.repeat(40)}`, { method: 'PUT', body: JSON.stringify({ body: '', comments: [] }) })).status, 400);
      assert.equal((await fetch(url + 'review.json?key=live', { method: 'PUT', body: '{"body":1}' })).status, 400);
      assert.throws(() => readReviewInput({ body: '', comments: [{ id: 'x', path: 'a', line: 1, side: 'UP', body: '' }] }), /side/);

      const main = readFileSync(join(dir, 'src/main.ts'), 'utf8').split('\n');
      session.saveReview('live', JSON.stringify({ body: '', comments: [
        { id: 'b', path: 'src/main.ts', line: 1, side: 'RIGHT', body: 'Still here', code: main[0], created: 2 },
        { id: 'c', path: 'src/main.ts', line: 2, side: 'RIGHT', body: 'Was here', code: 'something else', created: 3 },
      ], viewed: {} }));
      session.saveReview('uncommitted', JSON.stringify({ body: 'Commit this', comments: [], viewed: {} }));
      assert.equal(JSON.parse(readFileSync(join(dir, '.dyffle/reviews/uncommitted.json'), 'utf8')).title, 'Uncommitted changes');
      const md = reviewsMarkdown(dir);
      assert.ok(md.includes(`## Commit ${second.slice(0, 7)}: Add auth module\n\nLooks good\n\n- **src/auth/auth.service.ts:1 in \`AuthService\`**\n`), md);
      assert.match(md, /src\/main\.ts:1\*\*\n/);
      assert.match(md, /src\/main\.ts:2\*\* \(outdated: the line changed since\)/);
      // The order of the picker: the whole branch, the commits, then the uncommitted changes.
      assert.deepEqual(md.match(/^## .*/gm).map((h) => h.split(':')[0]), ['## Whole branch (live)', `## Commit ${second.slice(0, 7)}`, '## Uncommitted changes']);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('serves files as the dyffle they are in shows them', async () => {
    const key = `commit-${second}`;
    const atCommit = git(dir, 'show', `${second}:src/auth/auth.service.ts`);
    appendFileSync(join(dir, 'src/auth/auth.service.ts'), '\n// after the commit\n');
    await session.tick();
    assert.equal(JSON.parse(session.source(key, 'src/auth/auth.service.ts')).text, atCommit);
    assert.ok(JSON.parse(session.source('uncommitted', 'src/auth/auth.service.ts')).text.includes('after the commit'));
    // The live dyffles serve their own tree: an edit since the last rebuild doesn't show yet.
    const file = join(dir, 'src/users/users.service.ts'), text = readFileSync(file, 'utf8');
    appendFileSync(file, '\n// not yet\n');
    assert.equal(JSON.parse(session.source('live', 'src/users/users.service.ts')).text, text);
    writeFileSync(file, text);
    // Unchanged files too, but nothing outside the dyffle, and no unknown commits.
    assert.ok(JSON.parse(session.source('live', 'src/main.ts')).text.includes('bootstrap'));
    for (const [k, path] of [['live', '../outside.ts'], ['live', '.dyffle/views.json'], ['live', 'tsconfig.json'], [`commit-${'0'.repeat(40)}`, 'src/main.ts'], ['x', 'src/main.ts']])
      assert.equal(session.source(k, path), undefined, `${k} ${path}`);
    const { server, url } = await serve(session, { port: 0 });
    try {
      assert.equal((await (await fetch(url + `source.json?key=${key}&path=src/auth/auth.service.ts`)).json()).text, atCommit);
      assert.equal((await fetch(url + 'source.json?key=live&path=../x')).status, 404);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('picks up the commits from its cache after a restart', async () => {
    const logs = [];
    const again = new LiveSession({ root: dir, baseRef: 'main', log: (m) => logs.push(m) });
    await again.start();
    await again.stop();
    assert.deepEqual(again.labels(), session.labels());
    assert.equal(again.index(2), session.index(2));
    assert.ok(!logs.some((m) => m.startsWith('Commit ') || m.startsWith('Indexing')), logs.join('\n'));
  });

  it('no longer takes posts', () => {
    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    assert.throws(() => execFileSync(process.execPath, [cli, 'post', '-m', 'hi'], { cwd: dir, stdio: 'pipe' }), (e) => /"dyffle post" was removed/.test(e.stderr.toString()));
  });
});

describe('the live tree and git gc', () => {
  const dirs = [];
  const tmp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'dyffle-refs-'));
    dirs.push(dir);
    return dir;
  };
  const repo = () => {
    const dir = tmp();
    mkdirSync(join(dir, 'pkg/src'), { recursive: true });
    writeFileSync(join(dir, 'pkg/src/a.ts'), 'export const a = 1;\n');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    git(dir, 'checkout', '-qb', 'feature');
    return dir;
  };
  const linked = (main) => {
    const wt = join(tmp(), 'wt');
    git(main, 'worktree', 'add', '-q', '--detach', wt, 'main');
    return wt;
  };
  const start = async (root) => {
    const session = new LiveSession({ root, baseRef: 'main' });
    await session.start();
    return session;
  };
  const rev = (root, ref) => git(root, 'rev-parse', ref).trim();
  const refs = (root, prefix = 'refs/dyffle') => git(root, 'for-each-ref', '--format=%(refname)', prefix).split('\n').filter(Boolean).sort();
  const exists = (root, object) => spawnSync('git', ['cat-file', '-e', object], { cwd: root }).status === 0;
  const gc = (root) => git(root, 'gc', '--prune=now', '--quiet');
  const liveRef = (root) => {
    const id = worktreeId(root);
    return id ? `refs/dyffle/worktrees/${id}/live` : 'refs/dyffle/live';
  };
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  const WIP = 'pkg/src/wip.ts';
  const TEXT = 'export const wip = 1;\n';
  const text = (session, key, file = WIP) => JSON.parse(session.source(key, file) ?? 'null')?.text;
  /**
   * A file only the live tree refers to. Git's stat cache trusts it, as it does after a pause; git
   * hashes a file from the last second again, which hides the bug. So a second version of a file
   * needs another size to be seen.
   */
  const addWip = async (root, session, file = WIP, body = TEXT) => {
    writeFileSync(join(root, file), body);
    const old = new Date(Date.now() - 3600_000);
    utimesSync(join(root, file), old, old);
    await session.tick();
    assert.equal(text(session, 'live', file), body);
  };
  /** Both live views read the file, and committing it gives a commit dyffle that has it. */
  const assertWorks = async (root, session) => {
    assert.equal(text(session, 'live'), TEXT);
    assert.equal(text(session, 'uncommitted'), TEXT);
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'Add wip');
    await session.tick();
    const sha = rev(root, 'HEAD');
    assert.equal(git(root, 'show', `${sha}:./${WIP}`), TEXT);
    assert.equal(text(session, `commit-${sha}`), TEXT);
    assert.equal(text(session, 'live'), TEXT);
  };
  /** What an older session left: objects only its index refers to, pruned. */
  const prune = (root) => {
    git(root, 'update-ref', '-d', liveRef(root));
    gc(root);
  };
  /** Lose a blob but not its tree, as a gc that was interrupted can. write-tree doesn't notice: it trusts the tree it cached. */
  const dropBlob = (root) => {
    const blob = rev(root, `${liveRef(root)}:./${WIP}`);
    const objects = git(root, 'rev-parse', '--git-path', 'objects').trim();
    rmSync(join(root, objects, blob.slice(0, 2), blob.slice(2)));
    assert.ok(!exists(root, blob));
    return blob;
  };

  it('keeps the live tree of a main worktree, off any branch and out of the real index', async () => {
    const main = repo();
    const head = rev(main, 'HEAD');
    const session = await start(main);
    try {
      await addWip(main, session);
      assert.equal(git(main, 'cat-file', '-t', 'refs/dyffle/live').trim(), 'tree');
      gc(main);
      assert.equal(git(main, 'rev-parse', `refs/dyffle/live:./${WIP}`).trim(), git(main, 'hash-object', WIP).trim());
      assert.equal(git(main, 'status', '--porcelain', '--', WIP), `?? ${WIP}\n`);
      assert.equal(rev(main, 'HEAD'), head);
      assert.deepEqual(refs(main), ['refs/dyffle/live']);
      await assertWorks(main, session);
    } finally {
      await session.stop();
    }
  });

  it('moves the live ref with every rebuild, and lets go of the old tree', async () => {
    const main = repo();
    const session = await start(main);
    try {
      await addWip(main, session);
      const first = rev(main, 'refs/dyffle/live');
      await addWip(main, session, WIP, 'export const wip = 22;\n');
      assert.notEqual(rev(main, 'refs/dyffle/live'), first);
      gc(main);
      assert.ok(!exists(main, first));
      assert.equal(text(session, 'live'), 'export const wip = 22;\n');
    } finally {
      await session.stop();
    }
  });

  it('keeps each linked worktree in a ref of its own, through gc run from any worktree', async () => {
    const main = repo();
    const roots = [linked(main), linked(main)];
    const sessions = [];
    try {
      for (const [i, root] of roots.entries()) {
        const session = await start(root);
        sessions.push(session);
        await addWip(root, session, WIP, `export const wip = '${i}';\n`);
      }
      assert.deepEqual(
        refs(main),
        roots.map((r) => `refs/dyffle/worktrees/${worktreeId(r)}/live`),
      );
      assert.notEqual(rev(main, liveRef(roots[0])), rev(main, liveRef(roots[1])));
      assert.deepEqual(refs(main, 'refs/worktree'), []);
      for (const from of [main, ...roots]) {
        gc(from);
        roots.forEach((root, i) => assert.equal(text(sessions[i], 'live'), `export const wip = '${i}';\n`));
      }
    } finally {
      await Promise.all(sessions.map((s) => s.stop()));
    }
  });

  it('keeps it across a stop', async () => {
    const main = repo();
    const first = await start(main);
    try {
      await addWip(main, first);
    } finally {
      await first.stop();
    }
    gc(main);
    const session = await start(main);
    try {
      await assertWorks(main, session);
    } finally {
      await session.stop();
    }
  });

  it('repairs a running session whose objects were pruned', async () => {
    const main = repo();
    const session = await start(main);
    try {
      await addWip(main, session);
      const tree = rev(main, 'refs/dyffle/live');
      prune(main);
      assert.ok(!exists(main, tree));
      // Right away, without waiting for a tick.
      assert.equal(text(session, 'live'), TEXT);
      assert.equal(rev(main, 'refs/dyffle/live'), tree);
      // The ref came back with the objects, though the tree is the same and nothing rebuilt.
      gc(main);
      assert.equal(text(session, 'uncommitted'), TEXT);
      prune(main);
      await session.tick();
      assert.equal(rev(main, 'refs/dyffle/live'), tree);
      prune(main);
      await assertWorks(main, session);
    } finally {
      await session.stop();
    }
  });

  it('repairs one where another file changed too, so that write-tree fails', async () => {
    const main = repo();
    const session = await start(main);
    try {
      await addWip(main, session);
      prune(main);
      writeFileSync(join(main, 'pkg/src/a.ts'), 'export const a = 2;\n');
      await session.tick();
      assert.deepEqual(JSON.parse(session.index(1)).pr.changedFiles.sort(), ['pkg/src/a.ts', WIP]);
      assert.equal(text(session, 'live'), TEXT);
    } finally {
      await session.stop();
    }
  });

  it('repairs a session started after its objects were pruned, on a main and a linked worktree', async () => {
    for (const root of [repo(), linked(repo())]) {
      const first = await start(root);
      try {
        await addWip(root, first);
      } finally {
        await first.stop();
      }
      const tree = rev(root, liveRef(root));
      prune(root);
      assert.ok(!exists(root, tree));
      const session = await start(root);
      try {
        assert.equal(rev(root, liveRef(root)), tree);
        await assertWorks(root, session);
      } finally {
        await session.stop();
      }
    }
  });

  it('repairs a missing blob under a tree that is there, when reading it fails', async () => {
    const main = repo();
    const session = await start(main);
    try {
      await addWip(main, session);
      const blob = dropBlob(main);
      assert.equal(text(session, 'live'), TEXT);
      assert.ok(exists(main, blob));
      await assertWorks(main, session);
    } finally {
      await session.stop();
    }
  });

  it('repairs a missing blob under a tree that is there, when it starts', async () => {
    const main = repo();
    const first = await start(main);
    try {
      await addWip(main, first);
    } finally {
      await first.stop();
    }
    const blob = dropBlob(main);
    const session = await start(main);
    try {
      assert.ok(exists(main, blob));
      await assertWorks(main, session);
    } finally {
      await session.stop();
    }
  });

  it('keeps tracked files that are ignored when it repairs', async () => {
    const main = repo();
    writeFileSync(join(main, '.gitignore'), 'pkg/src/tracked.ts\n');
    writeFileSync(join(main, 'pkg/src/tracked.ts'), 'export const t = 1;\n');
    git(main, 'add', '-f', '.gitignore', 'pkg/src/tracked.ts');
    git(main, 'commit', '-qm', 'tracked and ignored');
    const session = await start(main);
    try {
      await addWip(main, session);
      const tree = rev(main, 'refs/dyffle/live');
      prune(main);
      await session.tick();
      assert.equal(rev(main, 'refs/dyffle/live'), tree);
      assert.match(git(main, 'ls-tree', '-r', '--name-only', tree), /pkg\/src\/tracked\.ts/);
    } finally {
      await session.stop();
    }
  });

  it('removeWorktreeRefs removes a removed worktree\'s ref and no other, and gc then its tree', async () => {
    const main = repo();
    const root = linked(main);
    const keptRoot = linked(main);
    const session = await start(root);
    const kept = await start(keptRoot);
    const own = await start(main);
    try {
      await addWip(root, session, 'pkg/src/gone.ts', 'export const gone = 1;\n');
      await addWip(keptRoot, kept);
      const id = worktreeId(root);
      // Git numbers ids that clash, so one id is a prefix of the other: wt and wt1.
      assert.deepEqual([id, worktreeId(keptRoot)], ['wt', 'wt1']);
      const gone = liveRef(root);
      const tree = rev(main, gone);
      const others = () => refs(main).filter((r) => r !== gone).map((r) => [r, rev(main, r)]);
      const before = others();
      assert.equal(before.length, 2);

      assert.throws(() => removeWorktreeRefs(main, id), /still has this worktree/);
      await session.stop();
      git(main, 'worktree', 'remove', '--force', root);
      assert.equal(gone, `refs/dyffle/worktrees/${id}/live`);
      assert.ok(refs(main).includes(gone));
      assert.equal(removeWorktreeRefs(keptRoot, id), 1);
      assert.deepEqual(others(), before);
      assert.equal(removeWorktreeRefs(main, id), 0);
      assert.equal(removeWorktreeRefs(main, 'no-such-worktree'), 0);
      assert.equal(removeWorktreeRefs(main, '*'), 0);
      assert.deepEqual(others(), before);

      gc(main);
      assert.ok(!exists(main, tree));
      assert.equal(text(kept, 'live'), TEXT);
    } finally {
      await session.stop();
      await kept.stop();
      await own.stop();
    }
  });

  it('a new worktree on a removed one\'s id takes its ref over', async () => {
    const main = repo();
    const root = linked(main);
    const first = await start(root);
    await addWip(root, first, 'pkg/src/old.ts', 'export const old = 1;\n');
    await first.stop();
    const id = worktreeId(root);
    git(main, 'worktree', 'remove', '--force', root);
    git(main, 'worktree', 'add', '-q', '--detach', root, 'main');
    assert.equal(worktreeId(root), id);
    const session = await start(root);
    try {
      await addWip(root, session);
      assert.deepEqual(refs(main), [`refs/dyffle/worktrees/${id}/live`]);
      assert.doesNotMatch(git(main, 'ls-tree', '-r', '--name-only', liveRef(root)), /old\.ts/);
    } finally {
      await session.stop();
    }
  });

  it('works when reached through a symlink and from a subdirectory', async () => {
    const main = repo();
    assert.equal(worktreeId(main), undefined);
    const link = join(tmp(), 'link');
    symlinkSync(main, link, 'dir');
    const session = await start(join(link, 'pkg'));
    try {
      writeFileSync(join(main, WIP), TEXT);
      await session.tick();
      assert.deepEqual(refs(main), ['refs/dyffle/live']);
      assert.equal(git(main, 'show', `refs/dyffle/live:./${WIP}`), TEXT);
    } finally {
      await session.stop();
    }
  });

  it('leaves for-each-ref, git gc and fsck working in every worktree', async () => {
    const main = repo();
    const roots = [main, linked(main), linked(main)];
    const sessions = [];
    try {
      for (const root of roots) {
        const session = await start(root);
        sessions.push(session);
        await addWip(root, session, 'pkg/src/wip2.ts', `export const again = '${root}';\n`);
      }
      for (const from of roots) {
        // Without a format too: that one needs the objects.
        assert.equal(git(from, 'for-each-ref', 'refs/dyffle').trim().split('\n').length, 3);
        git(from, 'gc', '--quiet');
        gc(from);
        assert.equal(git(from, 'for-each-ref', 'refs/dyffle').trim().split('\n').length, 3);
        git(from, 'log', '--all', '--oneline');
        git(from, 'fsck', '--full', '--no-dangling');
        roots.forEach((root, i) => {
          assert.equal(git(root, 'cat-file', '-t', liveRef(root)).trim(), 'tree');
          assert.match(text(sessions[i], 'live', 'pkg/src/wip2.ts'), /again/);
        });
      }
    } finally {
      await Promise.all(sessions.map((s) => s.stop()));
    }
  });
});

describe('shared base index', () => {
  const dirs = [];
  const tmp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'dyffle-cache-'));
    dirs.push(dir);
    return dir;
  };
  /** A repository of `from` on main, with `n` linked worktrees of the same commit. */
  const worktrees = (from, n) => {
    const repo = tmp();
    from(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'base');
    return Array.from({ length: n }, () => {
      const wt = join(tmp(), 'wt');
      git(repo, 'worktree', 'add', '-q', '--detach', wt, 'main');
      return wt;
    });
  };
  const nest = (dir) => cpSync(join(fixture, 'base'), dir, { recursive: true });
  const small = (dir) => {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src/a.ts'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'src/b.ts'), "import { a } from './a';\nexport const b = a;\n");
  };
  /** Run a session from start to stop; returns its log and merged branch index. */
  const run = async (root, opts = {}) => {
    const log = [];
    const session = new LiveSession({ root, baseRef: 'main', log: (m) => log.push(m), ...opts });
    await session.start();
    const merged = JSON.parse(session.index(0));
    await session.stop();
    return { log, merged, indexed: log.some((m) => m.startsWith('Indexing')) };
  };
  const stored = (cache) => readdirSync(cache).sort();
  const onlyFile = (cache) => {
    const [name] = stored(cache);
    return join(cache, name);
  };
  const withoutTime = ({ generatedAt: _g, ...index }) => index;
  after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it('builds the base once for two worktrees, and the second merges as if it had built it', async () => {
    const [a, b] = worktrees(nest, 2);
    const cache = join(tmp(), 'not/yet/there');
    const first = await run(a, { baseCacheDir: cache });
    assert.ok(first.indexed);
    const commit = git(a, 'rev-parse', 'HEAD').trim();
    assert.deepEqual(stored(cache), [`base-${commit.slice(0, 12)}.json`]);
    assert.deepEqual(readdirSync(join(a, '.dyffle')).filter((f) => f.startsWith('base-')), []);

    // Nothing of the first worktree may be needed once its index is stored.
    const text = readFileSync(onlyFile(cache), 'utf8');
    const { root, ...paths } = JSON.parse(text);
    assert.equal(root, a);
    assert.ok(!JSON.stringify(paths).includes(a) && !text.includes('dyffle-base-'), 'an absolute path is left in the index');
    git(b, 'worktree', 'remove', '--force', a);

    cpSync(join(fixture, 'pr'), b, { recursive: true });
    writeFileSync(join(b, 'src/users/users.service.ts'), readFileSync(join(b, 'src/users/users.service.ts'), 'utf8').replace('findAllLegacy()', 'findAllLegacy(limit: number)'));
    const second = await run(b, { baseCacheDir: cache });
    assert.ok(!second.indexed, second.log.join('\n'));
    assert.deepEqual(readdirSync(join(b, '.dyffle')).filter((f) => f.startsWith('base-')), []);
    assert.equal(second.merged.root, b);
    assert.ok(second.merged.checks.summary.filesChanged > 0);

    // The same worktree and change with a base of its own: this is what the cache must reproduce.
    const own = await run(b);
    assert.ok(own.indexed);
    assert.deepEqual(readdirSync(join(b, '.dyffle')).filter((f) => f.startsWith('base-')), [`base-${commit.slice(0, 12)}.json`]);
    assert.deepEqual(withoutTime(second.merged), withoutTime(own.merged));
  });

  it('builds once when sessions in one process start at the same moment', async () => {
    const [a, b] = worktrees(small, 2);
    const baseCacheDir = tmp();
    const results = await Promise.all([run(a, { baseCacheDir }), run(b, { baseCacheDir })]);
    assert.deepEqual(results.map((r) => r.indexed), [true, false]);
    assert.equal(stored(baseCacheDir).length, 1);
  });

  it('survives two processes building the same commit at once', async () => {
    const [a, b] = worktrees(nest, 2);
    const baseCacheDir = tmp();
    const entry = new URL('../dist/index.js', import.meta.url).href;
    const script = `import { LiveSession } from ${JSON.stringify(entry)};
      const s = new LiveSession({ root: process.argv[1], baseRef: 'main', baseCacheDir: process.argv[2] });
      await s.start();
      await s.stop();`;
    const codes = await Promise.all(
      [a, b].map(
        (root) =>
          new Promise((done) => {
            spawn(process.execPath, ['--input-type=module', '-e', script, root, baseCacheDir], { stdio: 'inherit' }).once('exit', done);
          }),
      ),
    );
    assert.deepEqual(codes, [0, 0]);
    assert.equal(stored(baseCacheDir).length, 1, stored(baseCacheDir).join());
    assert.equal(JSON.parse(readFileSync(onlyFile(baseCacheDir), 'utf8')).kind, 'base');
    assert.ok(!(await run(a, { baseCacheDir })).indexed);
  });

  it('keeps indexes of different include, exclude and tsconfig options apart', async () => {
    const [a, b] = worktrees((dir) => {
      small(dir);
      writeFileSync(join(dir, 'tsconfig.json'), '{ "compilerOptions": { "strict": true } }\n');
      writeFileSync(join(dir, 'tsconfig.other.json'), '{ "compilerOptions": { "strict": false } }\n');
    }, 2);
    const baseCacheDir = tmp();
    const paths = (r) => r.merged.files.map((f) => f.path).sort();

    const plain = await run(a, { baseCacheDir });
    assert.ok(plain.indexed);
    assert.deepEqual(paths(plain), ['src/a.ts', 'src/b.ts']);

    const included = await run(b, { baseCacheDir, include: ['src/a.ts'] });
    assert.ok(included.indexed, 'include must not reuse the plain index');
    assert.deepEqual(paths(included), ['src/a.ts']);

    const excluded = await run(b, { baseCacheDir, exclude: ['src/a.ts'] });
    assert.ok(excluded.indexed, 'exclude must not reuse the plain index');
    assert.deepEqual(paths(excluded), ['src/b.ts']);

    assert.ok((await run(b, { baseCacheDir, tsconfig: join(b, 'tsconfig.other.json') })).indexed, 'tsconfig must not reuse the plain index');
    assert.equal(stored(baseCacheDir).length, 4);

    // The same options on another worktree do share, though the tsconfig's absolute path differs.
    assert.ok(!(await run(a, { baseCacheDir, include: ['src/a.ts'] })).indexed);
    assert.ok(!(await run(a, { baseCacheDir, tsconfig: join(a, 'tsconfig.other.json') })).indexed);
    assert.ok(!(await run(b, { baseCacheDir })).indexed);
    assert.equal(stored(baseCacheDir).length, 4);
  });

  it('keeps projects in different folders of one commit apart', async () => {
    const [a] = worktrees((dir) => {
      for (const pkg of ['one', 'two']) {
        mkdirSync(join(dir, pkg, 'src'), { recursive: true });
        writeFileSync(join(dir, pkg, `src/${pkg}.ts`), `export const ${pkg} = 1;\n`);
      }
    }, 1);
    const baseCacheDir = tmp();
    const one = await run(join(a, 'one'), { baseCacheDir });
    const two = await run(join(a, 'two'), { baseCacheDir });
    assert.ok(one.indexed && two.indexed);
    assert.deepEqual(one.merged.files.map((f) => f.path), ['src/one.ts']);
    assert.deepEqual(two.merged.files.map((f) => f.path), ['src/two.ts']);
  });

  it('rebuilds and replaces a file it cannot use', async () => {
    const [a] = worktrees(small, 1);
    const baseCacheDir = tmp();
    await run(a, { baseCacheDir });
    const file = onlyFile(baseCacheDir);
    const good = JSON.parse(readFileSync(file, 'utf8'));
    const bad = {
      truncated: JSON.stringify(good).slice(0, 50),
      empty: '',
      null: 'null',
      'no nodes': JSON.stringify({ ...good, nodes: undefined }),
      'another commit': JSON.stringify({ ...good, commit: '0'.repeat(40) }),
      'another schema': JSON.stringify({ ...good, schemaVersion: good.schemaVersion + 1 }),
      'another dyffle': JSON.stringify({ ...good, tool: { ...good.tool, version: '0.0.0-old' } }),
    };
    for (const [what, text] of Object.entries(bad)) {
      writeFileSync(file, text);
      const r = await run(a, { baseCacheDir });
      assert.ok(r.indexed, what);
      assert.deepEqual(r.merged.files.map((f) => f.path).sort(), ['src/a.ts', 'src/b.ts'], what);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).commit, good.commit, what);
      assert.ok(!(await run(a, { baseCacheDir })).indexed, what);
    }
    assert.equal(stored(baseCacheDir).length, 1);
  });

  it('carries on, with a warning, when the file cannot be stored', async () => {
    const [a] = worktrees(small, 1);
    const cache = tmp();
    const notDir = join(cache, 'file');
    writeFileSync(notDir, '');
    const r = await run(a, { baseCacheDir: notDir });
    assert.ok(r.indexed);
    assert.ok(r.log.some((m) => m.startsWith('warning: could not store the base index')), r.log.join('\n'));
    assert.equal(r.merged.files.length, 2);

    // A folder where the file belongs: nothing to read, the rename fails, and no temp file stays.
    const commit = git(a, 'rev-parse', 'HEAD').trim();
    mkdirSync(join(cache, 'c', `base-${commit.slice(0, 12)}.json`), { recursive: true });
    const blocked = await run(a, { baseCacheDir: join(cache, 'c') });
    assert.ok(blocked.indexed);
    assert.ok(blocked.log.some((m) => m.startsWith('warning: could not store the base index')), blocked.log.join('\n'));
    assert.equal(stored(join(cache, 'c')).length, 1);
  });
});

describe('unannounce', () => {
  let roots = [];
  const root = () => {
    const dir = mkdtempSync(join(tmpdir(), 'dyffle-'));
    roots.push(dir);
    mkdirSync(join(dir, '.dyffle'));
    return dir;
  };
  const serverJson = (dir) => join(dir, '.dyffle/server.json');
  // announce() and unannounce() need no started session or git repo.
  const session = (dir) => new LiveSession({ root: dir, baseRef: 'main' });
  after(() => roots.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it('removes the file announce() wrote, and only in its own root', () => {
    const [a, b] = [root(), root()];
    const [sa, sb] = [session(a), session(b)];
    sa.announce('http://127.0.0.1:1/');
    sb.announce('http://127.0.0.1:2/');
    sa.unannounce();
    assert.ok(!existsSync(serverJson(a)));
    assert.equal(JSON.parse(readFileSync(serverJson(b), 'utf8')).url, 'http://127.0.0.1:2/');
  });

  it('leaves the file of another process alone', () => {
    const dir = root();
    const other = JSON.stringify({ pid: process.pid + 1, url: 'http://127.0.0.1:1/' });
    writeFileSync(serverJson(dir), other);
    session(dir).unannounce();
    assert.equal(readFileSync(serverJson(dir), 'utf8'), other);
  });

  it('is no error on a missing or malformed file', () => {
    const dir = root();
    session(dir).unannounce();
    session(join(dir, 'no-such-root')).unannounce();
    for (const text of ['', '{"pid":', 'null', '12', '[]', `{"pid":"${process.pid}"}`]) {
      writeFileSync(serverJson(dir), text);
      session(dir).unannounce();
      assert.equal(readFileSync(serverJson(dir), 'utf8'), text);
    }
  });

  describe('dyffle watch quitting', () => {
    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    /** Run watch on a temp repo until server.json is there, run during(), SIGTERM it, return its exit code. */
    const watchUntilQuit = async (dir, during = () => {}) => {
      const child = spawn(process.execPath, [cli, 'watch', '--base-ref', 'main', '--root', dir, '--port', '0'], { stdio: 'ignore' });
      const exit = new Promise((r) => child.once('exit', (code) => r(code)));
      try {
        const deadline = Date.now() + 30000;
        while (!existsSync(serverJson(dir))) {
          assert.ok(Date.now() < deadline, 'watch did not announce itself');
          await new Promise((r) => setTimeout(r, 20));
        }
        during();
      } finally {
        child.kill('SIGTERM');
      }
      return exit;
    };
    const repo = () => {
      const dir = mkdtempSync(join(tmpdir(), 'dyffle-'));
      roots.push(dir);
      cpSync(join(fixture, 'base'), dir, { recursive: true });
      git(dir, 'init', '-q', '-b', 'main');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-qm', 'base');
      return dir;
    };

    it('removes its own server.json', async () => {
      const dir = repo();
      assert.equal(await watchUntilQuit(dir), 0);
      assert.ok(!existsSync(serverJson(dir)));
    });

    it('keeps a server.json another process took over', async () => {
      const dir = repo();
      const other = JSON.stringify({ pid: process.pid, url: 'http://127.0.0.1:1/' });
      assert.equal(await watchUntilQuit(dir, () => writeFileSync(serverJson(dir), other)), 0);
      assert.equal(readFileSync(serverJson(dir), 'utf8'), other);
    });
  });
});

describe('--port 0', () => {
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  let roots = [];
  const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'dyffle-'));
    roots.push(dir);
    return dir;
  };
  after(() => roots.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  /** Run the CLI until it prints its URL, call check(url), stop it. */
  const whileRunning = async (args, check) => {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    const exit = new Promise((r) => child.once('exit', r));
    try {
      let stderr = '';
      const url = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No URL printed:\n${stderr}`)), 60000);
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
          const found = /at (http:\/\/\S+)\s/.exec(stderr)?.[1];
          if (found) {
            clearTimeout(timer);
            resolve(found);
          }
        });
        exit.then(() => {
          clearTimeout(timer);
          reject(new Error(`Exited early:\n${stderr}`));
        });
      });
      const { hostname, port } = new URL(url);
      assert.equal(hostname, '127.0.0.1');
      assert.ok(Number(port) > 0);
      assert.notEqual(port, '4173');
      await check(url);
    } finally {
      child.kill('SIGTERM');
      await exit;
    }
  };

  it('dyffle serve binds a free port and prints its real URL', async () => {
    const file = join(tempDir(), 'merged.json');
    writeFileSync(file, JSON.stringify({ checks: {}, marker: 'port-zero' }));
    await whileRunning(['serve', file, '--port', '0'], async (url) => {
      assert.equal((await (await fetch(url + 'index.json')).json()).marker, 'port-zero');
    });
  });

  it('dyffle watch binds a free port, prints its real URL and announces it', async () => {
    const dir = tempDir();
    cpSync(join(fixture, 'base'), dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'base');
    await whileRunning(['watch', '--base-ref', 'main', '--root', dir, '--port', '0'], async (url) => {
      assert.equal(JSON.parse(readFileSync(join(dir, '.dyffle/server.json'), 'utf8')).url, url);
      assert.ok((await (await fetch(url + 'views.json')).json()).views.length);
    });
  });
});
