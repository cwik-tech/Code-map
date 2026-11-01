// Resolves static route candidates and labels IPC calls from proven entry reachability.
import { posix } from 'node:path';
import { parameter } from '../frameworks/next-routes.mjs';

/** Matches stored URL segments, including catch-all and optional catch-all, without runtime routing claims. */
export function matchesRoute(pattern, url) {
  if (pattern === url) return true;
  const expected = pattern.split('/').filter(Boolean), actual = url.split(/[?#]/)[0].split('/').filter(Boolean);
  let at = 0;
  for (const segment of expected) {
    const param = parameter(segment);
    if (param?.kind === 'optional-catch-all') return true;
    if (param?.kind === 'catch-all') return at < actual.length;
    if (at >= actual.length || (!param && segment !== actual[at])) return false;
    at++;
  }
  return at === actual.length;
}

/** Lists all matching endpoints with their actual folder parents and original routing metadata. */
export function routeItems(index, query) {
  const next = index.frameworks.nextjs;
  if (!next?.detected) return ['not found; UNKNOWN: Next.js was not detected. Search the code.'];
  const side = (route) => !route.analyzed ? 'not analyzed' : next.modules.find((item) => item.path === route.path)?.side ?? 'not classified';
  const endpoints = next.routes.filter((route) => query ? route.path === query || (['page', 'route', 'api'].includes(route.kind) && route.url && matchesRoute(route.url, query)) : ['page', 'route', 'api'].includes(route.kind));
  const results = endpoints.map((route) => {
    const folder = posix.dirname(route.path), pagesFolder = route.path.slice(0, route.path.indexOf('pages/') + 6);
    const parents = next.routes.filter((parent) => parent.path !== route.path && parent.root === route.root && parent.router === route.router
      && (route.router === 'app' ? ['layout', 'template', 'loading', 'error', 'global-error', 'not-found'].includes(parent.kind)
        && (folder === posix.dirname(parent.path) || folder.startsWith(`${posix.dirname(parent.path)}/`))
        : ['app', 'document'].includes(parent.kind) && parent.path.startsWith(pagesFolder)))
      .map((parent) => ({ path: parent.path, kind: parent.kind, side: side(parent) }));
    return { path: route.path, router: route.router, kind: route.kind, url: route.url, root: route.root,
      groups: route.groups, slots: route.slots, params: route.params, intercepts: route.intercepts,
      side: side(route), ...(route.methodState ? { methods: route.methodState === 'UNKNOWN' ? 'UNKNOWN' : route.methods } : {}), parents };
  });
  return results.length ? results : ['not found; UNKNOWN: rewrites, redirects and middleware were not analyzed. Search the code.'];
}

function reached(index, role) {
  const files = new Map(index.files.map((file) => [file.path, file])), seeds = index.frameworks.electron?.entries.filter((entry) => entry.role === role).map((entry) => entry.path) ?? [];
  const seen = new Set(seeds), queue = [...seen];
  for (const path of queue) for (const edge of files.get(path)?.imports ?? []) {
    if (edge.kind === 'type' || !files.has(edge.target) || seen.has(edge.target)) continue;
    seen.add(edge.target); queue.push(edge.target);
  }
  return seen;
}

/** Keeps endpoint kind separate from process evidence, including unresolved-entry and shared-module states. */
export function channelItems(index, name) {
  const ipc = index.frameworks.electronIpc;
  if (!ipc?.detected) return ['not found; UNKNOWN: Electron IPC was not analyzed.'];
  const main = reached(index, 'main'), preload = reached(index, 'preload');
  const processOf = (call) => {
    if (index.frameworks.electron?.unresolvedEntries.length || !index.frameworks.electron?.entries.some((item) => item.role === 'main')) return 'unknown';
    if (main.has(call.path) && preload.has(call.path)) return 'shared';
    if (main.has(call.path)) return 'main';
    if (preload.has(call.path)) return 'preload';
    return ['invoke', 'send', 'listen'].includes(call.kind) ? 'page, process not proven' : 'unknown';
  };
  const results = ipc.channels.filter((channel) => name === undefined || channel.channel === name || channel.pattern && name.startsWith(channel.channel))
    .map((channel) => ({ channel: channel.channel, match: channel.pattern ? 'pattern match' : 'exact',
      calls: [...new Map([...channel.producers, ...channel.consumers].map((call) => [`${call.path}:${call.line}:${call.kind}`, call])).values()]
        .map(({ path, line, kind, direction, wrapper }) => ({ path, line, kind, direction, wrapper, process: processOf({ path, kind }) })),
      leads: ipc.leads.filter((lead) => lead.channel === channel.channel).map((lead) => lead.ruleId) }));
  return [...(results.length ? results : ['not found; UNKNOWN: dynamic wiring can be absent from the index. Search the code.']), `UNKNOWN channels: ${ipc.unknownChannels.length}`];
}
