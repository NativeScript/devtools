/**
 * Edges the runtime adds from a native object to a JS object it holds, per instance, through a
 * strong global handle. Those handles are V8 roots, so a JS <-> native cycle would look alive
 * through "(Global handles)" even when nothing outside the cycle holds it; the native side's own
 * edge keeps the object reachable while the native object is. Class-level edges (Android's
 * ns:prototype, ns:callSuper, ns:metadata, ns:implementation) are left out: the runtime's class
 * cache keeps those objects alive with no instance at all.
 */
const RUNTIME_HANDLE_EDGES = new Set(['ns:block-callback', 'ns:owned', 'ns:state', 'ns:adapter']);

interface SnapshotJson {
  snapshot: { meta: { node_fields: string[]; edge_fields: string[]; edge_types: [string[]] }; edge_count: number };
  nodes: number[];
  edges: number[];
  strings: string[];
}

/**
 * Removes the "(Global handles)" edges to objects the runtime holds through its own handles.
 * Returns the snapshot unchanged (same string) when there is nothing to remove.
 */
export function dropRuntimeHandleRoots(text: string): { text: string; removed: number } {
  const json = JSON.parse(text) as SnapshotJson;
  const { node_fields: nodeFields, edge_fields: edgeFields, edge_types: edgeTypes } = json.snapshot.meta;
  const nodeStride = nodeFields.length;
  const edgeStride = edgeFields.length;
  const nameAt = nodeFields.indexOf('name');
  const countAt = nodeFields.indexOf('edge_count');
  const typeAt = edgeFields.indexOf('type');
  const nameOrIndexAt = edgeFields.indexOf('name_or_index');
  const toAt = edgeFields.indexOf('to_node');
  const named = new Set(['context', 'property', 'internal', 'shortcut', 'weak'].map((type) => edgeTypes[0].indexOf(type)));

  const held = new Set<number>();
  let globalHandles = -1;
  let globalHandlesFirstEdge = 0;
  for (let node = 0, edge = 0; node < json.nodes.length; node += nodeStride) {
    if (globalHandles < 0 && json.strings[json.nodes[node + nameAt]].startsWith('(Global handles)')) {
      globalHandles = node;
      globalHandlesFirstEdge = edge;
    }
    const end = edge + json.nodes[node + countAt] * edgeStride;
    for (; edge < end; edge += edgeStride) {
      if (named.has(json.edges[edge + typeAt]) && RUNTIME_HANDLE_EDGES.has(json.strings[json.edges[edge + nameOrIndexAt]])) {
        held.add(json.edges[edge + toAt]);
      }
    }
  }
  if (globalHandles < 0 || held.size === 0) return { text, removed: 0 };

  const count = json.nodes[globalHandles + countAt];
  const kept: number[] = [];
  for (let i = 0; i < count; i++) {
    const edge = globalHandlesFirstEdge + i * edgeStride;
    if (!held.has(json.edges[edge + toAt])) for (let f = 0; f < edgeStride; f++) kept.push(json.edges[edge + f]);
  }
  const removed = count - kept.length / edgeStride;
  if (removed === 0) return { text, removed: 0 };
  json.edges = json.edges.slice(0, globalHandlesFirstEdge).concat(kept, json.edges.slice(globalHandlesFirstEdge + count * edgeStride));
  json.nodes[globalHandles + countAt] = kept.length / edgeStride;
  json.snapshot.edge_count -= removed;
  return { text: JSON.stringify(json), removed };
}
