import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapSmapLine, parseSmap } from '../src/main/native-debug/smap.ts';

// The SourceDebugExtension ART reports for a Kotlin class whose `sum` inlines `traced` from the same file.
const COUNTER_SMAP = `SMAP
Counter.kt
Kotlin
*S Kotlin
*F
+ 1 Counter.kt
com/example/nsdebug/Counter
+ 2 Counter.kt
com/example/nsdebug/CounterKt
*L
1#1,29:1
21#2,3:30
*S KotlinDebug
*F
+ 1 Counter.kt
com/example/nsdebug/Counter
*L
9#1:30,3
*E
`;

test('maps lines of the class itself to themselves', () => {
  const smap = parseSmap(COUNTER_SMAP)!;
  assert.equal(smap.defaultStratum, 'Kotlin');
  assert.deepEqual(mapSmapLine(smap, 9), { file: { name: 'Counter.kt', path: 'com/example/nsdebug/Counter' }, line: 9 });
  assert.equal(mapSmapLine(smap, 29)?.line, 29);
});

test('maps inlined lines past the end of the file back to the inline function', () => {
  const smap = parseSmap(COUNTER_SMAP)!;
  assert.deepEqual(mapSmapLine(smap, 30), { file: { name: 'Counter.kt', path: 'com/example/nsdebug/CounterKt' }, line: 21 });
  assert.equal(mapSmapLine(smap, 31)?.line, 22);
  assert.equal(mapSmapLine(smap, 32)?.line, 23);
  assert.equal(mapSmapLine(smap, 33), null);
});

test('honours sticky file ids, output increments and files without a path', () => {
  const smap = parseSmap(`SMAP
Main.java
Java
*S Java
*F
1 Main.jsp
+ 2 inc.jsp
WEB-INF/inc.jsp
*L
1#1:1
5,2:10,3
2#2:20
7:21
*E
`)!;
  assert.deepEqual(mapSmapLine(smap, 1), { file: { name: 'Main.jsp', path: null }, line: 1 });
  assert.equal(mapSmapLine(smap, 10)?.line, 5);
  assert.equal(mapSmapLine(smap, 12)?.line, 5);
  assert.equal(mapSmapLine(smap, 13)?.line, 6);
  assert.equal(mapSmapLine(smap, 16), null);
  assert.deepEqual(mapSmapLine(smap, 21), { file: { name: 'inc.jsp', path: 'WEB-INF/inc.jsp' }, line: 7 });
});

test('rejects text that is not an SMAP', () => {
  assert.equal(parseSmap(''), null);
  assert.equal(parseSmap('not a source map'), null);
});
