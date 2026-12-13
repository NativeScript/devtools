import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  classSource,
  indexSources,
  isInPackage,
  javaSourceRoots,
  packageOf,
  packagePattern,
  parseJavaSourceUrl,
  projectDirs,
  projectSourceRoots,
} from '../src/main/native-debug/java-sources.ts';

function write(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

test('names a class by its package and SourceFile, whatever its own name', () => {
  assert.equal(classSource('Lcom/example/Greeter;', 'Greeter.java').url, 'java://com/example/Greeter.java');
  assert.equal(classSource('Lcom/example/Greeter$1;', 'Greeter.java').url, 'java://com/example/Greeter.java');
  assert.equal(classSource('Lcom/example/CounterKt;', 'Counter.kt').url, 'java://com/example/Counter.kt');
  assert.equal(classSource('Lcom/example/Counter$sum$1;', 'Counter.kt').url, 'java://com/example/Counter.kt');
  assert.equal(classSource('Lcom/example/Outer$Inner;', null).url, 'java://com/example/Outer.java');
  assert.deepEqual(classSource('LTopLevel;', 'TopLevel.java'), { packagePath: '', sourceName: 'TopLevel.java', url: 'java://TopLevel.java' });
});

test('splits a source url back into package and file name', () => {
  assert.deepEqual(parseJavaSourceUrl('java://com/example/Counter.kt'), { packagePath: 'com/example', sourceName: 'Counter.kt' });
  assert.deepEqual(parseJavaSourceUrl('java://Main.java'), { packagePath: '', sourceName: 'Main.java' });
  assert.equal(parseJavaSourceUrl('java://org.nativescript.app'), null);
  assert.equal(parseJavaSourceUrl('file:///app/main.js'), null);
});

test('matches classes of exactly one package', () => {
  assert.equal(packagePattern('com/example'), 'com.example.*');
  assert.equal(packagePattern(''), null);
  assert.ok(isInPackage('Lcom/example/Foo$1;', 'com/example'));
  assert.ok(!isInPackage('Lcom/example/sub/Foo;', 'com/example'));
  assert.ok(isInPackage('LFoo;', ''));
});

test('reads the package declaration of Java and Kotlin files', () => {
  assert.equal(packageOf('/* package not.this */\npackage com.example.app;\n\nclass A {}'), 'com/example/app');
  assert.equal(packageOf('@file:JvmName("Utils")\npackage com.example.`fun`\n'), 'com/example/fun');
  assert.equal(packageOf('class Main {}'), '');
});

test('derives source roots from a NativeScript project and indexes them by package', (t) => {
  const project = mkdtempSync(path.join(os.tmpdir(), 'ns-java-sources-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  write(path.join(project, 'nativescript.config.ts'), "export default { id: 'org.example.app', appResourcesPath: 'res/App_Resources' };");
  const resources = path.join(project, 'res', 'App_Resources', 'Android', 'src', 'main');
  write(path.join(resources, 'java', 'com', 'example', 'Greeter.java'), 'package com.example;\nclass Greeter {}\n');
  // Kotlin doesn't require the directory to match the package.
  write(path.join(resources, 'kotlin', 'Counter.kt'), 'package com.example\nclass Counter\n');
  write(path.join(project, 'platforms', 'android', 'app', 'src', 'main', 'java', 'com', 'example', 'Greeter.java'), 'package com.example;\n// build copy\n');
  write(path.join(project, 'platforms', 'android', 'app', 'src', 'main', 'java', 'com', 'tns', 'Runtime.java'), 'package com.tns;\n');
  write(path.join(project, 'node_modules', '@scope', 'plugin', 'platforms', 'android', 'src', 'main', 'java', 'org', 'plugin', 'Native.java'), 'package org.plugin;\n');
  write(path.join(project, 'node_modules', '@scope', 'plugin', 'platforms', 'android', 'build', 'Gen.java'), 'package org.plugin;\n');
  write(path.join(project, 'node_modules', 'plain', 'index.js'), '');

  assert.deepEqual(projectDirs('org.example.app', {}, project), [project]);
  assert.deepEqual(projectDirs('org.other.app', {}, project), []);
  assert.deepEqual(projectDirs('org.other.app', { NS_DEVTOOLS_PROJECT_DIR: project }, '/'), [project]);

  const roots = projectSourceRoots(project);
  assert.equal(roots[0], path.join(resources, 'java'));
  const index = indexSources(javaSourceRoots('org.example.app', { NS_DEVTOOLS_PROJECT_DIR: project }, '/'));
  assert.deepEqual([...index.keys()].sort(), [
    'java://com/example/Counter.kt',
    'java://com/example/Greeter.java',
    'java://com/tns/Runtime.java',
    'java://org/plugin/Native.java',
  ]);
  assert.equal(index.get('java://com/example/Greeter.java')?.path, path.join(resources, 'java', 'com', 'example', 'Greeter.java'));
  assert.equal(index.get('java://com/example/Counter.kt')?.sourceName, 'Counter.kt');
});
