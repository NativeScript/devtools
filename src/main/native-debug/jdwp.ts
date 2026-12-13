import net from 'node:net';

const HANDSHAKE = 'JDWP-Handshake';
const HEADER_SIZE = 11;
const REPLY_FLAG = 0x80;

export const Tag = {
  ARRAY: 91, BYTE: 66, CHAR: 67, OBJECT: 76, FLOAT: 70, DOUBLE: 68, INT: 73, LONG: 74, SHORT: 83,
  VOID: 86, BOOLEAN: 90, STRING: 115, THREAD: 116, THREAD_GROUP: 103, CLASS_LOADER: 108, CLASS_OBJECT: 99,
} as const;

export const EventKind = { SINGLE_STEP: 1, BREAKPOINT: 2, CLASS_PREPARE: 8, VM_DEATH: 99 } as const;
export const SuspendPolicy = { NONE: 0, EVENT_THREAD: 1, ALL: 2 } as const;
export const StepDepth = { INTO: 0, OVER: 1, OUT: 2 } as const;

export const ErrorCode = { ABSENT_INFORMATION: 101, NATIVE_METHOD: 511, THREAD_NOT_SUSPENDED: 13, NOT_IMPLEMENTED: 99 } as const;

export class JdwpError extends Error {
  readonly code: number;
  constructor(code: number, command: string) {
    super(`JDWP ${command} failed with error ${code}`);
    this.code = code;
  }
}

export interface IdSizes {
  field: number;
  method: number;
  object: number;
  referenceType: number;
  frame: number;
}

export interface Location {
  typeTag: number;
  classId: bigint;
  methodId: bigint;
  index: bigint;
}

export interface Value {
  tag: number;
  value: number | bigint | boolean | null;
}

export interface JdwpEvent {
  kind: number;
  requestId: number;
  thread?: bigint;
  location?: Location;
  /** CLASS_PREPARE: the prepared class. */
  classId?: bigint;
  signature?: string;
}

export class Reader {
  private offset = 0;
  private readonly buffer: Buffer;
  private readonly sizes: IdSizes;
  constructor(buffer: Buffer, sizes: IdSizes) {
    this.buffer = buffer;
    this.sizes = sizes;
  }
  u8(): number { return this.buffer.readUInt8(this.offset++); }
  i32(): number { const v = this.buffer.readInt32BE(this.offset); this.offset += 4; return v; }
  i64(): bigint { const v = this.buffer.readBigInt64BE(this.offset); this.offset += 8; return v; }
  id(size: number): bigint {
    const v = size === 8 ? this.buffer.readBigUInt64BE(this.offset) : BigInt(this.buffer.readUIntBE(this.offset, size));
    this.offset += size;
    return v;
  }
  objectId(): bigint { return this.id(this.sizes.object); }
  refTypeId(): bigint { return this.id(this.sizes.referenceType); }
  methodId(): bigint { return this.id(this.sizes.method); }
  fieldId(): bigint { return this.id(this.sizes.field); }
  frameId(): bigint { return this.id(this.sizes.frame); }
  string(): string {
    const length = this.i32();
    const v = this.buffer.toString('utf8', this.offset, this.offset + length);
    this.offset += length;
    return v;
  }
  bool(): boolean { return this.u8() !== 0; }
  location(): Location {
    return { typeTag: this.u8(), classId: this.refTypeId(), methodId: this.methodId(), index: this.i64() };
  }
  untaggedValue(tag: number): Value {
    switch (tag) {
      case Tag.BYTE: return { tag, value: this.buffer.readInt8(this.offset++) };
      case Tag.BOOLEAN: return { tag, value: this.bool() };
      case Tag.CHAR: { const v = this.buffer.readUInt16BE(this.offset); this.offset += 2; return { tag, value: v }; }
      case Tag.SHORT: { const v = this.buffer.readInt16BE(this.offset); this.offset += 2; return { tag, value: v }; }
      case Tag.INT: return { tag, value: this.i32() };
      case Tag.FLOAT: { const v = this.buffer.readFloatBE(this.offset); this.offset += 4; return { tag, value: v }; }
      case Tag.LONG: return { tag, value: this.i64() };
      case Tag.DOUBLE: { const v = this.buffer.readDoubleBE(this.offset); this.offset += 8; return { tag, value: v }; }
      case Tag.VOID: return { tag, value: null };
      default: return { tag, value: this.objectId() };
    }
  }
  value(): Value { return this.untaggedValue(this.u8()); }
}

export class Writer {
  private chunks: Buffer[] = [];
  private readonly sizes: IdSizes;
  constructor(sizes: IdSizes) {
    this.sizes = sizes;
  }
  u8(v: number): this { this.chunks.push(Buffer.from([v])); return this; }
  i32(v: number): this { const b = Buffer.alloc(4); b.writeInt32BE(v); this.chunks.push(b); return this; }
  i64(v: bigint): this { const b = Buffer.alloc(8); b.writeBigInt64BE(v); this.chunks.push(b); return this; }
  id(v: bigint, size: number): this {
    const b = Buffer.alloc(size);
    if (size === 8) b.writeBigUInt64BE(v);
    else b.writeUIntBE(Number(v), 0, size);
    this.chunks.push(b);
    return this;
  }
  objectId(v: bigint): this { return this.id(v, this.sizes.object); }
  refTypeId(v: bigint): this { return this.id(v, this.sizes.referenceType); }
  methodId(v: bigint): this { return this.id(v, this.sizes.method); }
  fieldId(v: bigint): this { return this.id(v, this.sizes.field); }
  frameId(v: bigint): this { return this.id(v, this.sizes.frame); }
  string(v: string): this { const b = Buffer.from(v, 'utf8'); this.i32(b.length); this.chunks.push(b); return this; }
  location(l: Location): this { return this.u8(l.typeTag).refTypeId(l.classId).methodId(l.methodId).i64(l.index); }
  build(): Buffer { return Buffer.concat(this.chunks); }
}

export interface MethodInfo { methodId: bigint; name: string; signature: string; modBits: number }
export interface LineTable { start: bigint; end: bigint; lines: { index: bigint; line: number }[] }
export interface Variable { codeIndex: bigint; name: string; signature: string; length: number; slot: number }
export interface FieldInfo { fieldId: bigint; name: string; signature: string; modBits: number }

/** A minimal JDWP client: one socket, one outstanding-request map, events delivered to a callback. */
export class JdwpClient {
  sizes: IdSizes = { field: 8, method: 8, object: 8, referenceType: 8, frame: 8 };
  private nextId = 1;
  private pending = new Map<number, { resolve: (data: Buffer) => void; reject: (error: Error) => void; name: string }>();
  private buffered = Buffer.alloc(0);
  private eventListeners: ((events: JdwpEvent[], suspendPolicy: number) => void)[] = [];
  private closeListeners: ((reason: string) => void)[] = [];
  private closed = false;
  private readonly socket: net.Socket;

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('close', () => this.onClose('socket closed'));
    socket.on('error', (error) => this.onClose(error.message));
  }

  static async connect(port: number, host = '127.0.0.1'): Promise<JdwpClient> {
    const socket = net.connect(port, host);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.write(HANDSHAKE);
    const reply = await new Promise<Buffer>((resolve, reject) => {
      let got = Buffer.alloc(0);
      const timer = setTimeout(() => reject(new Error('JDWP handshake timed out (is another debugger attached?)')), 5000);
      const onData = (chunk: Buffer) => {
        got = Buffer.concat([got, chunk]);
        if (got.length >= HANDSHAKE.length) {
          clearTimeout(timer);
          socket.off('data', onData);
          if (got.length > HANDSHAKE.length) socket.unshift(got.subarray(HANDSHAKE.length));
          resolve(got.subarray(0, HANDSHAKE.length));
        }
      };
      socket.on('data', onData);
      socket.once('close', () => reject(new Error('JDWP connection closed during handshake (is another debugger attached?)')));
    });
    if (reply.toString('ascii') !== HANDSHAKE) throw new Error(`Bad JDWP handshake: ${reply.toString('ascii')}`);
    const client = new JdwpClient(socket);
    const r = await client.command(1, 7, Buffer.alloc(0), 'VirtualMachine.IDSizes');
    client.sizes = { field: r.i32(), method: r.i32(), object: r.i32(), referenceType: r.i32(), frame: r.i32() };
    return client;
  }

  onEvents(listener: (events: JdwpEvent[], suspendPolicy: number) => void): void { this.eventListeners.push(listener); }
  onClosed(listener: (reason: string) => void): void { this.closeListeners.push(listener); }

  /** Disposes the VM mirror first, which resumes every thread this client suspended. */
  close(): void {
    if (this.closed) return;
    const fallback = setTimeout(() => this.socket.destroy(), 500);
    this.command(1, 6, Buffer.alloc(0), 'VirtualMachine.Dispose')
      .catch(() => undefined)
      .finally(() => {
        clearTimeout(fallback);
        this.socket.destroy();
      });
  }

  writer(): Writer { return new Writer(this.sizes); }

  async command(set: number, cmd: number, data: Buffer, name = `${set}.${cmd}`): Promise<Reader> {
    if (this.closed) throw new Error('JDWP connection is closed');
    const id = this.nextId++;
    const header = Buffer.alloc(HEADER_SIZE);
    header.writeUInt32BE(HEADER_SIZE + data.length, 0);
    header.writeUInt32BE(id, 4);
    header.writeUInt8(0, 8);
    header.writeUInt8(set, 9);
    header.writeUInt8(cmd, 10);
    const reply = new Promise<Buffer>((resolve, reject) => this.pending.set(id, { resolve, reject, name }));
    this.socket.write(Buffer.concat([header, data]));
    return new Reader(await reply, this.sizes);
  }

  private onData(chunk: Buffer): void {
    this.buffered = Buffer.concat([this.buffered, chunk]);
    while (this.buffered.length >= HEADER_SIZE) {
      const length = this.buffered.readUInt32BE(0);
      if (this.buffered.length < length) return;
      const packet = this.buffered.subarray(0, length);
      this.buffered = this.buffered.subarray(length);
      const id = packet.readUInt32BE(4);
      const flags = packet.readUInt8(8);
      if (flags & REPLY_FLAG) {
        const errorCode = packet.readUInt16BE(9);
        const request = this.pending.get(id);
        if (!request) continue;
        this.pending.delete(id);
        if (errorCode) request.reject(new JdwpError(errorCode, request.name));
        else request.resolve(packet.subarray(HEADER_SIZE));
      } else if (packet.readUInt8(9) === 64 && packet.readUInt8(10) === 100) {
        this.onComposite(new Reader(packet.subarray(HEADER_SIZE), this.sizes));
      }
    }
  }

  private onComposite(r: Reader): void {
    const suspendPolicy = r.u8();
    const count = r.i32();
    const events: JdwpEvent[] = [];
    for (let i = 0; i < count; i++) {
      const kind = r.u8();
      const requestId = r.i32();
      switch (kind) {
        case EventKind.SINGLE_STEP:
        case EventKind.BREAKPOINT:
          events.push({ kind, requestId, thread: r.objectId(), location: r.location() });
          break;
        case EventKind.CLASS_PREPARE: {
          const thread = r.objectId();
          r.u8();
          const classId = r.refTypeId();
          const signature = r.string();
          r.i32();
          events.push({ kind, requestId, thread, classId, signature });
          break;
        }
        case EventKind.VM_DEATH:
          events.push({ kind, requestId });
          break;
        default:
          // Other event kinds aren't requested, and their layouts differ; stop parsing.
          events.push({ kind, requestId });
          i = count;
      }
    }
    for (const listener of this.eventListeners) listener(events, suspendPolicy);
  }

  private onClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.pending.values()) request.reject(new Error(`JDWP connection closed: ${reason}`));
    this.pending.clear();
    for (const listener of this.closeListeners) listener(reason);
  }

  // --- VirtualMachine (1) ---
  async allThreads(): Promise<bigint[]> {
    const r = await this.command(1, 4, Buffer.alloc(0), 'VirtualMachine.AllThreads');
    return Array.from({ length: r.i32() }, () => r.objectId());
  }
  async allClasses(): Promise<{ typeTag: number; typeId: bigint; signature: string; status: number }[]> {
    const r = await this.command(1, 3, Buffer.alloc(0), 'VirtualMachine.AllClasses');
    return Array.from({ length: r.i32() }, () => ({ typeTag: r.u8(), typeId: r.refTypeId(), signature: r.string(), status: r.i32() }));
  }
  async classesBySignature(signature: string): Promise<{ typeTag: number; typeId: bigint }[]> {
    const r = await this.command(1, 2, this.writer().string(signature).build(), 'VirtualMachine.ClassesBySignature');
    return Array.from({ length: r.i32() }, () => { const typeTag = r.u8(); const typeId = r.refTypeId(); r.i32(); return { typeTag, typeId }; });
  }
  async suspendVm(): Promise<void> { await this.command(1, 8, Buffer.alloc(0), 'VirtualMachine.Suspend'); }
  async resumeVm(): Promise<void> { await this.command(1, 9, Buffer.alloc(0), 'VirtualMachine.Resume'); }
  async createString(value: string): Promise<bigint> {
    return (await this.command(1, 11, this.writer().string(value).build(), 'VirtualMachine.CreateString')).objectId();
  }

  // --- ReferenceType (2) ---
  async signature(refType: bigint): Promise<string> {
    return (await this.command(2, 1, this.writer().refTypeId(refType).build(), 'ReferenceType.Signature')).string();
  }
  async fields(refType: bigint): Promise<FieldInfo[]> {
    const r = await this.command(2, 4, this.writer().refTypeId(refType).build(), 'ReferenceType.Fields');
    return Array.from({ length: r.i32() }, () => ({ fieldId: r.fieldId(), name: r.string(), signature: r.string(), modBits: r.i32() }));
  }
  async methods(refType: bigint): Promise<MethodInfo[]> {
    const r = await this.command(2, 5, this.writer().refTypeId(refType).build(), 'ReferenceType.Methods');
    return Array.from({ length: r.i32() }, () => ({ methodId: r.methodId(), name: r.string(), signature: r.string(), modBits: r.i32() }));
  }
  async sourceFile(refType: bigint): Promise<string | null> {
    try {
      return (await this.command(2, 7, this.writer().refTypeId(refType).build(), 'ReferenceType.SourceFile')).string();
    } catch (error) {
      if (error instanceof JdwpError && error.code === ErrorCode.ABSENT_INFORMATION) return null;
      throw error;
    }
  }
  /** The class's SMAP, or null when it has none. */
  async sourceDebugExtension(refType: bigint): Promise<string | null> {
    try {
      return (await this.command(2, 12, this.writer().refTypeId(refType).build(), 'ReferenceType.SourceDebugExtension')).string();
    } catch (error) {
      if (error instanceof JdwpError && (error.code === ErrorCode.ABSENT_INFORMATION || error.code === ErrorCode.NOT_IMPLEMENTED)) return null;
      throw error;
    }
  }
  async superclass(classId: bigint): Promise<bigint> {
    return (await this.command(3, 1, this.writer().refTypeId(classId).build(), 'ClassType.Superclass')).refTypeId();
  }

  // --- Method (6) ---
  async lineTable(refType: bigint, methodId: bigint): Promise<LineTable | null> {
    try {
      const r = await this.command(6, 1, this.writer().refTypeId(refType).methodId(methodId).build(), 'Method.LineTable');
      const start = r.i64();
      const end = r.i64();
      const lines = Array.from({ length: r.i32() }, () => ({ index: r.i64(), line: r.i32() }));
      return { start, end, lines };
    } catch (error) {
      if (error instanceof JdwpError && (error.code === ErrorCode.ABSENT_INFORMATION || error.code === ErrorCode.NATIVE_METHOD)) return null;
      throw error;
    }
  }
  async variableTable(refType: bigint, methodId: bigint): Promise<{ argCount: number; variables: Variable[] } | null> {
    try {
      const r = await this.command(6, 2, this.writer().refTypeId(refType).methodId(methodId).build(), 'Method.VariableTable');
      const argCount = r.i32();
      const variables = Array.from({ length: r.i32() }, () => ({ codeIndex: r.i64(), name: r.string(), signature: r.string(), length: r.i32(), slot: r.i32() }));
      return { argCount, variables };
    } catch (error) {
      if (error instanceof JdwpError && (error.code === ErrorCode.ABSENT_INFORMATION || error.code === ErrorCode.NATIVE_METHOD)) return null;
      throw error;
    }
  }

  // --- ObjectReference (9) ---
  async referenceType(objectId: bigint): Promise<{ typeTag: number; typeId: bigint }> {
    const r = await this.command(9, 1, this.writer().objectId(objectId).build(), 'ObjectReference.ReferenceType');
    return { typeTag: r.u8(), typeId: r.refTypeId() };
  }
  async getFieldValues(objectId: bigint, fieldIds: bigint[]): Promise<Value[]> {
    const w = this.writer().objectId(objectId).i32(fieldIds.length);
    for (const id of fieldIds) w.fieldId(id);
    const r = await this.command(9, 2, w.build(), 'ObjectReference.GetValues');
    return Array.from({ length: r.i32() }, () => r.value());
  }
  async getStaticValues(refType: bigint, fieldIds: bigint[]): Promise<Value[]> {
    const w = this.writer().refTypeId(refType).i32(fieldIds.length);
    for (const id of fieldIds) w.fieldId(id);
    const r = await this.command(2, 6, w.build(), 'ReferenceType.GetValues');
    return Array.from({ length: r.i32() }, () => r.value());
  }

  // --- StringReference (10) ---
  async stringValue(objectId: bigint): Promise<string> {
    return (await this.command(10, 1, this.writer().objectId(objectId).build(), 'StringReference.Value')).string();
  }

  // --- ThreadReference (11) ---
  async threadName(thread: bigint): Promise<string> {
    return (await this.command(11, 1, this.writer().objectId(thread).build(), 'ThreadReference.Name')).string();
  }
  async suspendThread(thread: bigint): Promise<void> { await this.command(11, 2, this.writer().objectId(thread).build(), 'ThreadReference.Suspend'); }
  async resumeThread(thread: bigint): Promise<void> { await this.command(11, 3, this.writer().objectId(thread).build(), 'ThreadReference.Resume'); }
  async suspendCount(thread: bigint): Promise<number> {
    return (await this.command(11, 12, this.writer().objectId(thread).build(), 'ThreadReference.SuspendCount')).i32();
  }
  async frames(thread: bigint, start = 0, length = -1): Promise<{ frameId: bigint; location: Location }[]> {
    const r = await this.command(11, 6, this.writer().objectId(thread).i32(start).i32(length).build(), 'ThreadReference.Frames');
    return Array.from({ length: r.i32() }, () => ({ frameId: r.frameId(), location: r.location() }));
  }

  // --- ArrayReference (13) ---
  async arrayLength(arrayId: bigint): Promise<number> {
    return (await this.command(13, 1, this.writer().objectId(arrayId).build(), 'ArrayReference.Length')).i32();
  }
  async arrayValues(arrayId: bigint, first: number, length: number): Promise<Value[]> {
    const r = await this.command(13, 2, this.writer().objectId(arrayId).i32(first).i32(length).build(), 'ArrayReference.GetValues');
    const tag = r.u8();
    const count = r.i32();
    const primitive = tag !== Tag.OBJECT && tag !== Tag.ARRAY && tag !== Tag.STRING && tag !== Tag.THREAD && tag !== Tag.CLASS_OBJECT
      && tag !== Tag.CLASS_LOADER && tag !== Tag.THREAD_GROUP;
    return Array.from({ length: count }, () => (primitive ? r.untaggedValue(tag) : r.value()));
  }

  // --- EventRequest (15) ---
  async setStep(thread: bigint, depth: number): Promise<number> {
    const w = this.writer().u8(EventKind.SINGLE_STEP).u8(SuspendPolicy.EVENT_THREAD).i32(2);
    w.u8(10).objectId(thread).i32(1 /* LINE */).i32(depth);
    w.u8(1).i32(1); // Count: fire once.
    return (await this.command(15, 1, w.build(), 'EventRequest.Set(step)')).i32();
  }
  async setBreakpoint(location: Location): Promise<number> {
    const w = this.writer().u8(EventKind.BREAKPOINT).u8(SuspendPolicy.EVENT_THREAD).i32(1);
    w.u8(7).location(location);
    return (await this.command(15, 1, w.build(), 'EventRequest.Set(breakpoint)')).i32();
  }
  /**
   * Reports classes as they are prepared, suspending the preparing thread until it is resumed.
   * Both filters must match; `sourceName` is JDWP's SourceNameMatch, which matches the `SourceFile`.
   */
  async setClassPrepare(classPattern: string | null, sourceName: string | null): Promise<number> {
    const modifiers = (classPattern ? 1 : 0) + (sourceName ? 1 : 0);
    const w = this.writer().u8(EventKind.CLASS_PREPARE).u8(SuspendPolicy.EVENT_THREAD).i32(modifiers);
    if (classPattern) w.u8(5).string(classPattern);
    if (sourceName) w.u8(12).string(sourceName);
    return (await this.command(15, 1, w.build(), 'EventRequest.Set(class prepare)')).i32();
  }
  async clearRequest(kind: number, requestId: number): Promise<void> {
    await this.command(15, 2, this.writer().u8(kind).i32(requestId).build(), 'EventRequest.Clear');
  }

  // --- StackFrame (16) ---
  async frameValues(thread: bigint, frame: bigint, slots: { slot: number; tag: number }[]): Promise<Value[]> {
    const w = this.writer().objectId(thread).frameId(frame).i32(slots.length);
    for (const { slot, tag } of slots) w.i32(slot).u8(tag);
    const r = await this.command(16, 1, w.build(), 'StackFrame.GetValues');
    return Array.from({ length: r.i32() }, () => r.value());
  }
  async thisObject(thread: bigint, frame: bigint): Promise<Value> {
    return (await this.command(16, 3, this.writer().objectId(thread).frameId(frame).build(), 'StackFrame.ThisObject')).value();
  }
}
