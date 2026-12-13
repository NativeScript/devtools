import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dropRuntimeHandleRoots } from '../src/main/proxy/heap-snapshot.ts';

// Nodes: [type, name, id, self_size, edge_count]; edges: [type, name_or_index, to_node].
function snapshot() {
  const strings = ['', '(GC roots)', '(Global handles)', 'ObjC NSBlockOperation', 'closure', 'other', 'ns:block-callback', 'ns:retain'];
  const nodes = [
    9, 1, 1, 0, 1, // 0: root -> (Global handles)
    9, 2, 2, 0, 2, // 5: (Global handles) -> closure, other
    8, 3, 3, 0, 1, // 10: native -[ns:block-callback]-> closure
    5, 4, 4, 0, 1, // 15: closure -[ns:retain]-> native
    5, 5, 5, 0, 0, // 20: other
  ];
  const edges = [1, 1, 5, 1, 1, 15, 1, 2, 20, 2, 6, 15, 2, 7, 10];
  return {
    snapshot: {
      meta: {
        node_fields: ['type', 'name', 'id', 'self_size', 'edge_count'],
        node_types: [['hidden', 'array', 'string', 'object', 'code', 'closure', 'regexp', 'number', 'native', 'synthetic']],
        edge_fields: ['type', 'name_or_index', 'to_node'],
        edge_types: [['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak']],
      },
      node_count: 5,
      edge_count: 5,
    },
    nodes,
    edges,
    strings,
  };
}

test('drops the global handle roots of objects the runtime holds for native objects', () => {
  const { text, removed } = dropRuntimeHandleRoots(JSON.stringify(snapshot()));
  assert.equal(removed, 1);
  const json = JSON.parse(text);
  assert.equal(json.nodes[9], 1);
  assert.equal(json.snapshot.edge_count, 4);
  assert.deepEqual(json.edges, [1, 1, 5, 1, 2, 20, 2, 6, 15, 2, 7, 10]);
});

test('leaves a snapshot without runtime edges untouched', () => {
  const plain = snapshot();
  plain.strings[6] = 'unrelated';
  const text = JSON.stringify(plain);
  assert.deepEqual(dropRuntimeHandleRoots(text), { text, removed: 0 });
});
