/**
 * Where the flows use states and objects - the answer to the message `getStateUsages` that admin sends to every
 * instance with `common.supportedMessages.stateUsages` (`StateUsagesRequest` / `StateUsagesAnswer` of js-controller 8,
 * defined here, as the published `@iobroker/types` may not have them yet). admin shows it in the object browser and
 * warns with it before an object is deleted.
 *
 * The flows are the file the running Node-RED reads and writes (see {@link getFlowsFile}): `flows.json` in the user
 * directory of Node-RED (`iobroker-data/node-red` or `node-red.<instance>`), which the adapter copies into the object
 * `node-red.<instance>.flows`, or with the projects feature the flow file of the active project. The nodes of this
 * adapter (nodes/ioBroker.js) name their ID in `topic`; it is derived here exactly as the nodes do at runtime. A node
 * without a topic uses `msg.topic`, whose ID is not known.
 */
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

/** `read`: the value is read or shown, `write`: it is written or controlled, `trigger`: its change starts something */
export type StateUsageAccess = 'read' | 'write' | 'trigger';

/** One usage as admin expects it (`StateUsage` of js-controller 8) */
export interface StateUsage {
    /** The ID, or the pattern if `pattern` is set */
    id: string;
    /** `id` has a `*` wildcard */
    pattern?: boolean;
    access?: StateUsageAccess[];
    /** The place, coarse to fine, in the language of the request: flow or subflow, node */
    where: string[];
    /** The object that holds the usage: `node-red.<instance>.flows` */
    objectId?: string;
    /** The editor with the node selected; with the placeholders of `common.localLinks` */
    link?: string;
    /** false if the node does not run */
    active?: boolean;
    runtime?: boolean;
}

/** The request of admin (`StateUsagesRequest` of js-controller 8) */
export interface StateUsagesRequest {
    /** Only the usages of these IDs, including the patterns that match one of them; without them all */
    ids?: string[];
    /** The language of `where` */
    lang?: ioBroker.Languages;
}

/** The answer (`StateUsagesAnswer` of js-controller 8) */
export interface StateUsagesAnswer {
    version: 1;
    usages: StateUsage[];
    error?: string;
}

/** Where in the flows an ID is used, before it is put into words: one per node */
export interface FlowUsage {
    /** The ID, or the pattern if `pattern` is set */
    id: string;
    pattern?: boolean;
    access: StateUsageAccess[];
    node: { id: string; type: string; name?: string };
    /** The flow (tab) or the subflow the node is in; missing if it is in none */
    container?: { id: string; subflow?: boolean; name?: string };
    /** false: the node does not run - it is disabled, its flow is disabled or its subflow is used by no running node */
    active: boolean;
}

/** One entry of the flows file, as far as it is read here */
interface FlowNode {
    id?: unknown;
    type?: unknown;
    /** The flow or the subflow the node is in */
    z?: unknown;
    name?: unknown;
    /** The name of a flow */
    label?: unknown;
    topic?: unknown;
    /** The node is disabled */
    d?: unknown;
    /** The flow is disabled */
    disabled?: unknown;
}

/** What each node of this adapter does with its ID. `ioBroker sendTo` names no state. */
const NODE_ACCESS: Record<string, StateUsageAccess> = {
    'ioBroker in': 'trigger',
    'ioBroker out': 'write',
    'ioBroker get': 'read',
    'ioBroker get object': 'read',
    'ioBroker list': 'read',
};

/** The same expressions as in nodes/ioBroker.js: an ID with adapter and instance, e.g. `hm-rpc.0.` */
const VALID_ID = /^[_A-Za-z0-9ÄÖÜäöüа-яА-Я][-_A-Za-z0-9ÄÖÜäöüа-яА-Я]+\.\d+\./;
/** Like {@link VALID_ID}, but the instance may be a wildcard, e.g. `hm-rpc.*.ABC.1.STATE` */
const VALID_PATTERN = /^[_A-Za-z0-9ÄÖÜäöüа-яА-Я][-_A-Za-z0-9ÄÖÜäöüа-яА-Я]+\.(\d+|\*)\./;

/** A property like `${NAME}` or `$(NAME)`: Node-RED replaces it at runtime with an environment variable */
const ENV_VAR = /^\$\{\S+\}$|^\$\(\S+\)$/;

/**
 * The ID a node of this adapter uses, derived as the node does it in nodes/ioBroker.js: `/` becomes `.`, an ID
 * without adapter and instance is one of this instance. `ioBroker in` without a topic subscribes `*` of this
 * instance; the other nodes take `msg.topic` then, which is not known here.
 *
 * @param type the type of the node, e.g. `ioBroker in`
 * @param topic the `topic` of the node
 * @param namespace the namespace of the instance, e.g. `node-red.0`
 * @returns the ID or the pattern, null if the node names none or one it cannot use
 */
export function getNodeStateId(type: string, topic: unknown, namespace: string): { id: string; pattern?: true } | null {
    if (!NODE_ACCESS[type] || (topic !== undefined && topic !== null && typeof topic !== 'string')) {
        return null;
    }
    const isIn = type === 'ioBroker in';
    const isList = type === 'ioBroker list';
    let id = topic || (isIn ? '*' : '');
    if (!id || ENV_VAR.test(id)) {
        return null;
    }
    id = id.replace(/\//g, '.');
    // "in" and "list" accept a wildcard as instance, the others only a number
    const valid = isIn || isList ? VALID_PATTERN.test(id) : VALID_ID.test(id);
    if (!valid && !id.startsWith('system.') && !id.startsWith(namespace)) {
        id = `${namespace}.${id}`;
    }
    if (isList) {
        // the node lists the objects that match: getForeignObjects(pattern)
        return { id, pattern: true };
    }
    if (id.includes('*')) {
        // "in" subscribes the pattern; "out", "get" and "get object" reject it as invalid ID
        return isIn ? { id, pattern: true } : null;
    }
    return { id };
}

/** A text property of a node, if it has one */
function text(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Lists where the flows use which IDs: one entry per node of this adapter.
 *
 * @param flows the parsed flows file: the list of nodes (or `{flows: [...]}`)
 * @param namespace the namespace of the instance, e.g. `node-red.0`
 */
export function analyzeFlows(flows: unknown, namespace: string): FlowUsage[] {
    const list: unknown[] = Array.isArray(flows)
        ? flows
        : flows && typeof flows === 'object' && Array.isArray((flows as { flows?: unknown }).flows)
          ? (flows as { flows: unknown[] }).flows
          : [];
    const nodes = list.filter((node): node is FlowNode => !!node && typeof node === 'object');

    const tabs = new Map<string, { name?: string; disabled: boolean }>();
    const subflows = new Map<string, { name?: string }>();
    for (const node of nodes) {
        if (typeof node.id !== 'string') {
            continue;
        }
        if (node.type === 'tab') {
            tabs.set(node.id, { name: text(node.label), disabled: node.disabled === true });
        } else if (node.type === 'subflow') {
            subflows.set(node.id, { name: text(node.name) });
        }
    }

    // A subflow runs if an enabled instance of it is on an enabled flow or in a subflow that runs
    const runningSubflows = new Set<string>();
    const runs = (container: unknown): boolean => {
        if (typeof container !== 'string') {
            return true;
        }
        const tab = tabs.get(container);
        if (tab) {
            return !tab.disabled;
        }
        // a node on a flow that is missing: Node-RED creates the flow
        return subflows.has(container) ? runningSubflows.has(container) : true;
    };
    let changed = true;
    while (changed) {
        changed = false;
        for (const node of nodes) {
            if (typeof node.type !== 'string' || !node.type.startsWith('subflow:') || node.d === true) {
                continue;
            }
            const subflow = node.type.substring(8);
            if (subflows.has(subflow) && !runningSubflows.has(subflow) && runs(node.z)) {
                runningSubflows.add(subflow);
                changed = true;
            }
        }
    }

    const result: FlowUsage[] = [];
    for (const node of nodes) {
        if (typeof node.type !== 'string' || typeof node.id !== 'string' || !NODE_ACCESS[node.type]) {
            continue;
        }
        const stateId = getNodeStateId(node.type, node.topic, namespace);
        if (!stateId) {
            continue;
        }
        let container: FlowUsage['container'];
        if (typeof node.z === 'string') {
            const tab = tabs.get(node.z);
            const subflow = subflows.get(node.z);
            if (tab) {
                container = { id: node.z, name: tab.name };
            } else if (subflow) {
                container = { id: node.z, subflow: true, name: subflow.name };
            }
        }
        result.push({
            ...stateId,
            access: [NODE_ACCESS[node.type]],
            node: { id: node.id, type: node.type, name: text(node.name) },
            container,
            active: node.d !== true && runs(node.z),
        });
    }
    return result;
}

/**
 * Converts a pattern (`*` or `/regex/flags`) into a regular expression; null if it is broken.
 *
 * @param pattern the pattern
 */
export function patternToRegExp(pattern: string): RegExp | null {
    try {
        const m = pattern.match(/^\/(.+)\/([a-z]*)$/);
        if (m) {
            return new RegExp(m[1], m[2].replace(/[gy]/g, ''));
        }
        return new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
    } catch {
        return null;
    }
}

const WORDS: Record<string, ioBroker.Translated> = {
    'Flow %s': {
        en: 'Flow %s',
        de: 'Flow %s',
        ru: 'Поток %s',
        pt: 'Fluxo %s',
        nl: 'Flow %s',
        fr: 'Flux %s',
        it: 'Flusso %s',
        es: 'Flujo %s',
        pl: 'Przepływ %s',
        uk: 'Потік %s',
        'zh-cn': '流程 %s',
    },
    'Subflow "%s"': {
        en: 'Subflow "%s"',
        de: 'Subflow "%s"',
        ru: 'Подпоток "%s"',
        pt: 'Subfluxo "%s"',
        nl: 'Subflow "%s"',
        fr: 'Sous-flux "%s"',
        it: 'Subflow "%s"',
        es: 'Subflujo "%s"',
        pl: 'Podprzepływ "%s"',
        uk: 'Підпотік "%s"',
        'zh-cn': '子流程 "%s"',
    },
};

function translate(word: string, lang: ioBroker.Languages | undefined, arg: string): string {
    const text = WORDS[word][lang || 'en'] || WORDS[word].en;
    return text.replace('%s', arg);
}

/** The editor of Node-RED, as `_default` in `common.localLinks` */
const EDITOR_LINK = 'http%s%://%ip%:%port%%httpAdminRoot%';

export interface CollectOptions {
    /** The usages of the flows, see `analyzeFlows` */
    usages: FlowUsage[];
    /** The namespace of the instance, e.g. `node-red.0` */
    namespace: string;
    /** The flows are those of this project, not those of `flows.json` that the object `<namespace>.flows` holds */
    project?: string;
    /** Only the usages of these IDs, including the patterns that match one of them */
    ids?: string[];
    lang?: ioBroker.Languages;
}

/**
 * The usages of the flows in the form admin expects.
 *
 * @param options the usages and the request
 */
export function collectStateUsages(options: CollectOptions): StateUsage[] {
    const { usages, namespace, project, ids, lang } = options;
    const wanted = ids?.length ? new Set(ids) : null;
    const regExps = new Map<string, RegExp | null>();
    const matches = (id: string, pattern?: boolean): boolean => {
        if (!wanted) {
            return true;
        }
        if (!pattern) {
            return wanted.has(id);
        }
        let re = regExps.get(id);
        if (re === undefined) {
            re = patternToRegExp(id);
            regExps.set(id, re);
        }
        if (!re) {
            return false;
        }
        for (const one of wanted) {
            if (re.test(one)) {
                return true;
            }
        }
        return false;
    };

    const result: StateUsage[] = [];
    for (const usage of usages) {
        if (!matches(usage.id, usage.pattern)) {
            continue;
        }
        const where: string[] = [];
        const { container, node } = usage;
        if (container?.subflow) {
            where.push(translate('Subflow "%s"', lang, container.name || container.id));
        } else if (container) {
            where.push(container.name || translate('Flow %s', lang, container.id));
        }
        where.push(node.name || node.type);
        const item: StateUsage = {
            id: usage.id,
            ...(usage.pattern ? { pattern: true } : {}),
            access: usage.access,
            where,
            // the flows of a project are in no object
            ...(project ? {} : { objectId: `${namespace}.flows` }),
            // the editor selects the node of `#node/<id>` once it has loaded the flows
            link: `${EDITOR_LINK}#node/${node.id}`,
        };
        if (!usage.active) {
            item.active = false;
        }
        result.push(item);
    }
    return result;
}

/** The flows file that Node-RED runs, see {@link getFlowsFile} */
export interface FlowsFile {
    /** The path; null if the active project names no flow file that can be used, so that no flows run */
    file: string | null;
    /** The name of the active project, if the file is the one of the project */
    project?: string;
}

/** The parsed content of a JSON file with an object; undefined if it is missing, broken or no object */
async function readJsonObject(file: string): Promise<Record<string, unknown> | undefined> {
    try {
        return asObject(JSON.parse(await readFile(file, 'utf8')));
    } catch {
        return undefined;
    }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** `path` is in the directory `dir` (and not `dir` itself) */
function isInside(dir: string, path: string): boolean {
    const rel = relative(dir, path);
    return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * The flows file the running Node-RED uses, found as Node-RED finds it (storage/localfilesystem of `@node-red/runtime`):
 * `flows.json` in its user directory (`flowFile` in settings.js), or, with the projects feature enabled, the flow file
 * of the active project. Node-RED keeps the active project in `.config.projects.json` of the user directory, the
 * `package.json` of the project names the flow file. Not seen here: Node-RED turns the projects feature off by itself
 * if it finds no git 2, and runs `flows.json` then.
 *
 * @param userDir the user directory of Node-RED, e.g. `iobroker-data/node-red`
 * @param projectsEnabled the projects feature is enabled in the instance (`editorTheme.projects.enabled`)
 */
export async function getFlowsFile(userDir: string, projectsEnabled: boolean): Promise<FlowsFile> {
    const flowsJson: FlowsFile = { file: join(userDir, 'flows.json') };
    if (!projectsEnabled) {
        return flowsJson;
    }
    const settings = await readJsonObject(join(userDir, '.config.projects.json'));
    const project = settings?.activeProject;
    if (typeof project !== 'string' || !project) {
        // no active project: Node-RED runs flows.json
        return flowsJson;
    }
    const projectsDir = resolve(userDir, 'projects');
    const projectDir = resolve(projectsDir, project);
    if (!isInside(projectsDir, projectDir)) {
        return { file: null, project };
    }
    // the project files may be in a sub directory of the repository
    const rootPath = asObject(asObject(settings?.projects)?.[project])?.rootPath;
    const root = typeof rootPath === 'string' ? rootPath : '';
    const pkg = await readJsonObject(join(projectDir, root, 'package.json'));
    const flowFile = asObject(asObject(pkg?.['node-red'])?.settings)?.flowFile;
    if (typeof flowFile !== 'string' || !flowFile) {
        // Node-RED does not start the flows of a project without package.json or flow file
        return { file: null, project };
    }
    const file = join(projectDir, root, flowFile);
    return isInside(projectDir, file) ? { file, project } : { file: null, project };
}

/** The analysis of the flows file, kept until the file changes */
export class FlowsUsageCache {
    private key = '';
    private usages: FlowUsage[] = [];

    /**
     * The usages of the flows file; reads and analyzes it only if it changed since the last call
     *
     * @param file the flows file, e.g. `iobroker-data/node-red/flows.json`
     * @param namespace the namespace of the instance, e.g. `node-red.0`
     * @returns no usages if the file does not exist (yet); throws if it cannot be read
     */
    async get(file: string, namespace: string): Promise<FlowUsage[]> {
        let key: string;
        try {
            const stats = await stat(file);
            key = `${file}:${namespace}:${stats.mtimeMs}:${stats.size}`;
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
                // no flows deployed yet
                this.key = '';
                this.usages = [];
                return this.usages;
            }
            throw e;
        }
        if (key !== this.key) {
            const content = await readFile(file, 'utf8');
            // an empty file is no flow
            this.usages = content.trim() ? analyzeFlows(JSON.parse(content), namespace) : [];
            this.key = key;
        }
        return this.usages;
    }
}
