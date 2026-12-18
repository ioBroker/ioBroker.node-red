'use strict';

const assert = require('node:assert').strict;
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { after, before, describe, it } = require('node:test');

// The compiled code (npm run build); loaded by its path, so the type check does not take in the build output
const { analyzeFlows, collectStateUsages, FlowsUsageCache, getFlowsFile, getNodeStateId, patternToRegExp } = require(
    join(__dirname, '..', 'build', 'lib', 'stateUsages.js'),
);

const NAMESPACE = 'node-red.0';
const LINK = 'http%s%://%ip%:%port%%httpAdminRoot%#node/';

/** A flows file: two flows (one disabled), a used and an unused subflow, a subflow only used inside another one */
function flows() {
    return [
        { id: 'tab1', type: 'tab', label: 'Kitchen', disabled: false },
        { id: 'tab2', type: 'tab', label: 'Old stuff', disabled: true },
        { id: 'sf1', type: 'subflow', name: 'Timer' },
        { id: 'sf2', type: 'subflow', name: 'Unused' },
        { id: 'sf3', type: 'subflow', name: 'Inner' },
        { id: 'sf4', type: 'subflow', name: 'Only in unused' },
        { id: 'n1', type: 'ioBroker in', z: 'tab1', name: 'Button', topic: 'hm-rpc.0.ABC.1.PRESS_SHORT' },
        { id: 'n2', type: 'ioBroker out', z: 'tab1', name: '', topic: 'kitchen/light' },
        { id: 'n3', type: 'ioBroker get', z: 'tab1', topic: 'javascript.0.temp', d: true },
        { id: 'n4', type: 'ioBroker get object', z: 'tab2', topic: '0_userdata.0.config' },
        { id: 'n5', type: 'ioBroker list', z: 'tab1', topic: 'hm-rpc.*.ABC.*' },
        // the ID comes from msg.topic or is no state
        { id: 'n6', type: 'ioBroker out', z: 'tab1', topic: '' },
        { id: 'n7', type: 'ioBroker get', z: 'tab1' },
        { id: 'n8', type: 'ioBroker sendTo', z: 'tab1', instance: 'telegram.0', command: 'send', topic: 'x.y' },
        { id: 'n9', type: 'debug', z: 'tab1', topic: 'hm-rpc.0.ABC.1.STATE' },
        // subflows
        { id: 'i1', type: 'subflow:sf1', z: 'tab1' },
        { id: 'i2', type: 'subflow:sf3', z: 'sf1' },
        { id: 'i3', type: 'subflow:sf4', z: 'sf2' },
        { id: 's1', type: 'ioBroker out', z: 'sf1', name: 'Timer done', topic: 'timer.done' },
        { id: 's2', type: 'ioBroker in', z: 'sf2', topic: 'system.adapter.admin.0.alive' },
        { id: 's3', type: 'ioBroker get', z: 'sf3', topic: 'inner.value' },
        { id: 's4', type: 'ioBroker get', z: 'sf4', topic: 'never.value' },
    ];
}

function collect(options) {
    return collectStateUsages({ usages: analyzeFlows(flows(), NAMESPACE), namespace: NAMESPACE, ...options });
}

describe('Test state usages', function () {
    describe('getNodeStateId', function () {
        it('takes a full ID as it is', function () {
            assert.deepEqual(getNodeStateId('ioBroker in', 'hm-rpc.0.ABC.1.STATE', NAMESPACE), {
                id: 'hm-rpc.0.ABC.1.STATE',
            });
            assert.deepEqual(getNodeStateId('ioBroker out', '0_userdata.0.x', NAMESPACE), { id: '0_userdata.0.x' });
            assert.deepEqual(getNodeStateId('ioBroker get', 'system.adapter.admin.0.alive', NAMESPACE), {
                id: 'system.adapter.admin.0.alive',
            });
            assert.deepEqual(getNodeStateId('ioBroker get object', 'node-red.0.flows', NAMESPACE), {
                id: 'node-red.0.flows',
            });
        });

        it('turns / into . and prefixes an ID without adapter and instance with the namespace', function () {
            assert.deepEqual(getNodeStateId('ioBroker out', 'kitchen/light', NAMESPACE), {
                id: 'node-red.0.kitchen.light',
            });
            assert.deepEqual(getNodeStateId('ioBroker get', 'javascript/0/temp', NAMESPACE), {
                id: 'javascript.0.temp',
            });
            assert.deepEqual(getNodeStateId('ioBroker in', 'a.b', 'node-red.1'), { id: 'node-red.1.a.b' });
            // no number as instance: relative
            assert.deepEqual(getNodeStateId('ioBroker get', 'hm-rpc.x.y', NAMESPACE), { id: 'node-red.0.hm-rpc.x.y' });
        });

        it('treats a wildcard of "ioBroker in" as pattern, also as instance', function () {
            assert.deepEqual(getNodeStateId('ioBroker in', 'hm-rpc.*.ABC.1.STATE', NAMESPACE), {
                id: 'hm-rpc.*.ABC.1.STATE',
                pattern: true,
            });
            assert.deepEqual(getNodeStateId('ioBroker in', 'hm-rpc.0.*', NAMESPACE), {
                id: 'hm-rpc.0.*',
                pattern: true,
            });
            assert.deepEqual(getNodeStateId('ioBroker in', '*.STATE', NAMESPACE), {
                id: 'node-red.0.*.STATE',
                pattern: true,
            });
            // without topic the node subscribes everything of its own instance
            assert.deepEqual(getNodeStateId('ioBroker in', '', NAMESPACE), { id: 'node-red.0.*', pattern: true });
            assert.deepEqual(getNodeStateId('ioBroker in', undefined, NAMESPACE), {
                id: 'node-red.0.*',
                pattern: true,
            });
        });

        it('takes the topic of "ioBroker list" as pattern', function () {
            assert.deepEqual(getNodeStateId('ioBroker list', 'hm-rpc.*.ABC', NAMESPACE), {
                id: 'hm-rpc.*.ABC',
                pattern: true,
            });
            assert.deepEqual(getNodeStateId('ioBroker list', 'devices/*', NAMESPACE), {
                id: 'node-red.0.devices.*',
                pattern: true,
            });
            assert.deepEqual(getNodeStateId('ioBroker list', 'zigbee.0.lamp', NAMESPACE), {
                id: 'zigbee.0.lamp',
                pattern: true,
            });
        });

        it('skips nodes whose ID is not known or not valid', function () {
            // msg.topic is used
            assert.equal(getNodeStateId('ioBroker out', '', NAMESPACE), null);
            assert.equal(getNodeStateId('ioBroker get', undefined, NAMESPACE), null);
            assert.equal(getNodeStateId('ioBroker get object', null, NAMESPACE), null);
            assert.equal(getNodeStateId('ioBroker list', '', NAMESPACE), null);
            // Node-RED fills in an environment variable
            assert.equal(getNodeStateId('ioBroker out', '${STATE_ID}', NAMESPACE), null);
            assert.equal(getNodeStateId('ioBroker in', '$(STATE_ID)', NAMESPACE), null);
            // a wildcard is an invalid ID for these nodes
            assert.equal(getNodeStateId('ioBroker out', 'hm-rpc.0.*', NAMESPACE), null);
            assert.equal(getNodeStateId('ioBroker get', 'a.*', NAMESPACE), null);
            assert.equal(getNodeStateId('ioBroker get object', '*', NAMESPACE), null);
            // no state, or broken
            assert.equal(getNodeStateId('ioBroker sendTo', 'a.b', NAMESPACE), null);
            assert.equal(getNodeStateId('debug', 'hm-rpc.0.a', NAMESPACE), null);
            assert.equal(getNodeStateId('ioBroker out', 5, NAMESPACE), null);
        });
    });

    describe('analyzeFlows', function () {
        it('lists the nodes of the adapter with their flow and whether they run', function () {
            assert.deepEqual(analyzeFlows(flows(), NAMESPACE), [
                {
                    id: 'hm-rpc.0.ABC.1.PRESS_SHORT',
                    access: ['trigger'],
                    node: { id: 'n1', type: 'ioBroker in', name: 'Button' },
                    container: { id: 'tab1', name: 'Kitchen' },
                    active: true,
                },
                {
                    id: 'node-red.0.kitchen.light',
                    access: ['write'],
                    node: { id: 'n2', type: 'ioBroker out', name: undefined },
                    container: { id: 'tab1', name: 'Kitchen' },
                    active: true,
                },
                {
                    id: 'javascript.0.temp',
                    access: ['read'],
                    node: { id: 'n3', type: 'ioBroker get', name: undefined },
                    container: { id: 'tab1', name: 'Kitchen' },
                    active: false,
                },
                {
                    id: '0_userdata.0.config',
                    access: ['read'],
                    node: { id: 'n4', type: 'ioBroker get object', name: undefined },
                    container: { id: 'tab2', name: 'Old stuff' },
                    active: false,
                },
                {
                    id: 'hm-rpc.*.ABC.*',
                    pattern: true,
                    access: ['read'],
                    node: { id: 'n5', type: 'ioBroker list', name: undefined },
                    container: { id: 'tab1', name: 'Kitchen' },
                    active: true,
                },
                {
                    id: 'node-red.0.timer.done',
                    access: ['write'],
                    node: { id: 's1', type: 'ioBroker out', name: 'Timer done' },
                    container: { id: 'sf1', subflow: true, name: 'Timer' },
                    active: true,
                },
                {
                    id: 'system.adapter.admin.0.alive',
                    access: ['trigger'],
                    node: { id: 's2', type: 'ioBroker in', name: undefined },
                    container: { id: 'sf2', subflow: true, name: 'Unused' },
                    active: false,
                },
                {
                    id: 'node-red.0.inner.value',
                    access: ['read'],
                    node: { id: 's3', type: 'ioBroker get', name: undefined },
                    container: { id: 'sf3', subflow: true, name: 'Inner' },
                    active: true,
                },
                {
                    id: 'node-red.0.never.value',
                    access: ['read'],
                    node: { id: 's4', type: 'ioBroker get', name: undefined },
                    container: { id: 'sf4', subflow: true, name: 'Only in unused' },
                    active: false,
                },
            ]);
        });

        it('does not run a subflow whose instances are all disabled or on a disabled flow', function () {
            const nodes = [
                { id: 'tab1', type: 'tab', label: 'On' },
                { id: 'tab2', type: 'tab', label: 'Off', disabled: true },
                { id: 'sf1', type: 'subflow', name: 'Timer' },
                { id: 'i1', type: 'subflow:sf1', z: 'tab1', d: true },
                { id: 'i2', type: 'subflow:sf1', z: 'tab2' },
                { id: 's1', type: 'ioBroker out', z: 'sf1', topic: 'x' },
            ];
            assert.equal(analyzeFlows(nodes, NAMESPACE)[0].active, false);
            nodes.push({ id: 'i3', type: 'subflow:sf1', z: 'tab1' });
            assert.equal(analyzeFlows(nodes, NAMESPACE)[0].active, true);
        });

        it('reads the format with revision and ignores what is no list of nodes', function () {
            const usages = analyzeFlows({ rev: 'abc', flows: flows() }, NAMESPACE);
            assert.equal(usages.length, 9);
            assert.deepEqual(analyzeFlows(null, NAMESPACE), []);
            assert.deepEqual(analyzeFlows({}, NAMESPACE), []);
            assert.deepEqual(analyzeFlows([null, 5, { type: 'ioBroker out' }], NAMESPACE), []);
        });

        it('keeps a node on a missing flow, without flow', function () {
            assert.deepEqual(analyzeFlows([{ id: 'n1', type: 'ioBroker get', z: 'gone', topic: 'a' }], NAMESPACE), [
                {
                    id: 'node-red.0.a',
                    access: ['read'],
                    node: { id: 'n1', type: 'ioBroker get', name: undefined },
                    container: undefined,
                    active: true,
                },
            ]);
        });
    });

    describe('collectStateUsages', function () {
        it('names the flow or subflow and the node, links to the node in the editor', function () {
            const usages = collect({ lang: 'en' });
            assert.equal(usages.length, 9);
            assert.deepEqual(usages[0], {
                id: 'hm-rpc.0.ABC.1.PRESS_SHORT',
                access: ['trigger'],
                where: ['Kitchen', 'Button'],
                objectId: 'node-red.0.flows',
                link: `${LINK}n1`,
            });
            // without name: the type of the node
            assert.deepEqual(usages[1].where, ['Kitchen', 'ioBroker out']);
            assert.deepEqual(usages[2], {
                id: 'javascript.0.temp',
                access: ['read'],
                where: ['Kitchen', 'ioBroker get'],
                objectId: 'node-red.0.flows',
                link: `${LINK}n3`,
                active: false,
            });
            assert.equal(usages[4].pattern, true);
            assert.deepEqual(usages[5].where, ['Subflow "Timer"', 'Timer done']);
            assert.equal(usages[5].link, `${LINK}s1`);
            assert.equal(usages[6].active, false);
        });

        it('translates the words', function () {
            assert.deepEqual(collect({ lang: 'ru' })[5].where, ['Подпоток "Timer"', 'Timer done']);
            assert.deepEqual(collect({ lang: 'de' })[5].where, ['Subflow "Timer"', 'Timer done']);
            // unknown language: English
            assert.deepEqual(collect({ lang: 'xx' })[5].where, ['Subflow "Timer"', 'Timer done']);
            const noLabel = analyzeFlows(
                [
                    { id: 'tab1', type: 'tab' },
                    { id: 'n1', type: 'ioBroker get', z: 'tab1', topic: 'a' },
                ],
                NAMESPACE,
            );
            assert.deepEqual(collectStateUsages({ usages: noLabel, namespace: NAMESPACE, lang: 'de' })[0].where, [
                'Flow tab1',
                'ioBroker get',
            ]);
        });

        it('names no object for the flows of a project', function () {
            const usages = collect({ project: 'Test' });
            assert.equal(usages.length, 9);
            assert.equal(
                usages.some(usage => 'objectId' in usage),
                false,
            );
            assert.equal(usages[0].link, `${LINK}n1`);
        });

        it('returns only the requested IDs and the patterns that match them', function () {
            const ids = list => collect({ ids: list }).map(usage => usage.id);
            assert.deepEqual(ids(['hm-rpc.1.ABC.STATE']), ['hm-rpc.*.ABC.*']);
            assert.deepEqual(ids(['hm-rpc.0.ABC.1.PRESS_SHORT', 'node-red.0.timer.done']), [
                'hm-rpc.0.ABC.1.PRESS_SHORT',
                'hm-rpc.*.ABC.*',
                'node-red.0.timer.done',
            ]);
            assert.deepEqual(ids(['zigbee.0.x']), []);
            // empty list: all
            assert.equal(ids([]).length, 9);
        });
    });

    describe('patternToRegExp', function () {
        it('converts wildcards and regular expressions', function () {
            assert.equal(patternToRegExp('hm-rpc.*.STATE').test('hm-rpc.0.ABC.STATE'), true);
            assert.equal(patternToRegExp('hm-rpc.*.STATE').test('hm-rpcX0.STATE'), false);
            assert.equal(patternToRegExp('/^a\\.\\d$/i').test('A.1'), true);
            assert.equal(patternToRegExp('/(/'), null);
        });
    });

    describe('FlowsUsageCache', function () {
        let dir;
        before(function () {
            dir = mkdtempSync(join(tmpdir(), 'node-red-usages-'));
        });
        after(function () {
            rmSync(dir, { recursive: true, force: true });
        });

        it('has no usages while there is no flows file', async function () {
            const cache = new FlowsUsageCache();
            assert.deepEqual(await cache.get(join(dir, 'missing.json'), NAMESPACE), []);
        });

        it('analyzes the file only after it changed', async function () {
            const file = join(dir, 'flows.json');
            const cache = new FlowsUsageCache();
            writeFileSync(file, JSON.stringify(flows(), null, 4));
            const first = await cache.get(file, NAMESPACE);
            assert.equal(first.length, 9);
            assert.equal(await cache.get(file, NAMESPACE), first);

            writeFileSync(file, JSON.stringify([{ id: 'n1', type: 'ioBroker out', z: 'x', topic: 'a' }]));
            const second = await cache.get(file, NAMESPACE);
            assert.notEqual(second, first);
            assert.deepEqual(
                second.map(usage => usage.id),
                ['node-red.0.a'],
            );

            writeFileSync(file, '');
            assert.deepEqual(await cache.get(file, NAMESPACE), []);
        });

        it('fails on a broken file and reads it again next time', async function () {
            const file = join(dir, 'broken.json');
            const cache = new FlowsUsageCache();
            writeFileSync(file, '[{"id": ');
            await assert.rejects(cache.get(file, NAMESPACE));
            writeFileSync(file, JSON.stringify([{ id: 'n1', type: 'ioBroker in', z: 'x', topic: 'a.b' }]));
            assert.deepEqual(
                (await cache.get(file, NAMESPACE)).map(usage => usage.id),
                ['node-red.0.a.b'],
            );
        });
    });

    describe('getFlowsFile', function () {
        let dir;
        before(function () {
            dir = mkdtempSync(join(tmpdir(), 'node-red-flows-file-'));
        });
        after(function () {
            rmSync(dir, { recursive: true, force: true });
        });

        /**
         * A user directory of Node-RED with the given active project and files
         *
         * @param {string} name the name of the directory
         * @param {{activeProject?: string, projects?: Record<string, object>, files?: Record<string, unknown>}} [options] the content
         */
        function userDir(name, { activeProject, projects, files } = {}) {
            const root = join(dir, name);
            mkdirSync(root, { recursive: true });
            if (activeProject !== undefined || projects) {
                writeFileSync(
                    join(root, '.config.projects.json'),
                    JSON.stringify({ projects: projects || {}, activeProject }),
                );
            }
            for (const [file, content] of Object.entries(files || {})) {
                mkdirSync(join(root, file, '..'), { recursive: true });
                writeFileSync(join(root, file), typeof content === 'string' ? content : JSON.stringify(content));
            }
            return root;
        }

        const pkg = flowFile => ({
            name: 'test',
            'node-red': { settings: { flowFile, credentialsFile: 'cred.json' } },
        });

        it('is flows.json without the projects feature, even if a project is active', async function () {
            const root = userDir('disabled', {
                activeProject: 'Test',
                files: { 'projects/Test/package.json': pkg('flows.json') },
            });
            assert.deepEqual(await getFlowsFile(root, false), { file: join(root, 'flows.json') });
        });

        it('is flows.json if no project is active', async function () {
            const none = userDir('no-config');
            assert.deepEqual(await getFlowsFile(none, true), { file: join(none, 'flows.json') });
            const noActive = userDir('no-active', { projects: { Test: {} } });
            assert.deepEqual(await getFlowsFile(noActive, true), { file: join(noActive, 'flows.json') });
            const broken = userDir('broken-config', { files: { '.config.projects.json': '{"activeProject": ' } });
            assert.deepEqual(await getFlowsFile(broken, true), { file: join(broken, 'flows.json') });
        });

        it('is the flow file the package.json of the active project names', async function () {
            const root = userDir('active', {
                activeProject: 'Test',
                projects: { Test: { credentialSecret: false } },
                files: { 'projects/Test/package.json': pkg('my-flows.json') },
            });
            assert.deepEqual(await getFlowsFile(root, true), {
                file: join(root, 'projects', 'Test', 'my-flows.json'),
                project: 'Test',
            });
        });

        it('takes the root path of the project into account', async function () {
            const root = userDir('root-path', {
                activeProject: 'Repo',
                projects: { Repo: { rootPath: 'node-red' } },
                files: { 'projects/Repo/node-red/package.json': pkg('flows.json') },
            });
            assert.deepEqual(await getFlowsFile(root, true), {
                file: join(root, 'projects', 'Repo', 'node-red', 'flows.json'),
                project: 'Repo',
            });
        });

        it('has no file if the project names none or one outside of it', async function () {
            const noPackage = userDir('no-package', { activeProject: 'Test' });
            assert.deepEqual(await getFlowsFile(noPackage, true), { file: null, project: 'Test' });
            const noFlowFile = userDir('no-flow-file', {
                activeProject: 'Test',
                files: { 'projects/Test/package.json': { name: 'test' } },
            });
            assert.deepEqual(await getFlowsFile(noFlowFile, true), { file: null, project: 'Test' });
            const outsideFile = userDir('outside-file', {
                activeProject: 'Test',
                files: { 'projects/Test/package.json': pkg('../../flows.json') },
            });
            assert.deepEqual(await getFlowsFile(outsideFile, true), { file: null, project: 'Test' });
            const outsideProject = userDir('outside-project', { activeProject: '..' });
            assert.deepEqual(await getFlowsFile(outsideProject, true), { file: null, project: '..' });
        });

        it('finds the usages of the project, not those of an old flows.json', async function () {
            const root = userDir('old-flows-json', {
                activeProject: 'Test',
                files: {
                    'flows.json': [
                        { id: 'tab1', type: 'tab', label: 'Old' },
                        { id: 'old', type: 'ioBroker in', z: 'tab1', topic: 'zigbee.0.a.state' },
                    ],
                    'projects/Test/package.json': pkg('flows.json'),
                    'projects/Test/flows.json': [
                        { id: 'tab2', type: 'tab', label: 'Test' },
                        { id: 'new', type: 'ioBroker in', z: 'tab2', topic: 'androidtv.0.tv.muted' },
                        { id: 'new2', type: 'ioBroker get', z: 'tab2', topic: 'zigbee.0.a.state' },
                    ],
                },
            });
            const flowsFile = await getFlowsFile(root, true);
            const usages = collectStateUsages({
                usages: await new FlowsUsageCache().get(flowsFile.file, NAMESPACE),
                namespace: NAMESPACE,
                project: flowsFile.project,
                ids: ['androidtv.0.tv.muted', 'zigbee.0.a.state'],
                lang: 'de',
            });
            assert.deepEqual(usages, [
                { id: 'androidtv.0.tv.muted', access: ['trigger'], where: ['Test', 'ioBroker in'], link: `${LINK}new` },
                { id: 'zigbee.0.a.state', access: ['read'], where: ['Test', 'ioBroker get'], link: `${LINK}new2` },
            ]);
        });
    });
});
