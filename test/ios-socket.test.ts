import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeIosMessage, IosMessageDecoder } from '../src/main/proxy/ios-socket.ts';

test('length prefix counts UTF-16LE bytes, not characters', () => {
  const frame = encodeIosMessage('{"a":"é😀"}');
  assert.equal(frame.readUInt32BE(0), Buffer.byteLength('{"a":"é😀"}', 'utf16le'));
  assert.equal(frame.length, 4 + frame.readUInt32BE(0));
});

test('decodes messages split across and packed into chunks', () => {
  const messages = ['{"id":1,"method":"Runtime.enable"}', '{"id":2,"result":{"text":"ação 😀"}}', '{}'];
  const stream = Buffer.concat(messages.map(encodeIosMessage));
  const decoder = new IosMessageDecoder();
  const decoded: string[] = [];
  for (let offset = 0; offset < stream.length; offset += 3) {
    decoded.push(...decoder.push(stream.subarray(offset, offset + 3)));
  }
  assert.deepEqual(decoded, messages);

  assert.deepEqual(new IosMessageDecoder().push(stream), messages);
});
