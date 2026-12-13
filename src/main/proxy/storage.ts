/**
 * Serves the app's `ApplicationSettings` (NSUserDefaults on iOS, the `prefs.db` SharedPreferences
 * on Android) as the page's one local storage area, over the DOMStorage domain.
 */

const BINDING = '__nsDevtoolsStorageChanged';
const CHANGE_DEBOUNCE_MS = 50;

type Op = 'appId' | 'list' | 'set' | 'remove' | 'clear' | 'watch';
type AppRequest = (method: string, params?: unknown) => Promise<{ result?: unknown; error?: { message: string } }>;
type Emit = (method: string, params: unknown) => void;
type Reply = { result: unknown } | { error: { code: number; message: string } };

interface StorageId {
  storageKey?: string;
  securityOrigin?: string;
  isLocalStorage?: boolean;
}

/**
 * Runs in the app. Bundled apps can't `require('@nativescript/core')` by name, so this talks to
 * the platform APIs that core's ApplicationSettings sits on, with core's encodings: Android
 * numbers are doubles stored as raw long bits, and only `prefs.db` holds the settings.
 */
const APP_SCRIPT = String.raw`(function (op, key, value, binding) {
  var g = globalThis;
  var notify = function () { if (typeof g[binding] === 'function') g[binding](''); };
  var isNumeric = function (text) { return typeof text === 'string' && text.trim() !== '' && !isNaN(Number(text)); };

  if (typeof g.NSUserDefaults !== 'undefined') {
    var defaults = g.NSUserDefaults.standardUserDefaults;
    var bundleId = g.NSBundle.mainBundle.bundleIdentifier;
    var show = function (v) { return v == null ? '' : typeof v === 'object' && v.description != null ? String(v.description) : String(v); };
    // The runtime turns every NSNumber into a JS number, so booleans only keep their type through
    // JSON, which serializes CFBooleans as true/false.
    var typed = function (domain, k) {
      try {
        var one = domain.dictionaryWithValuesForKeys(g.NSArray.arrayWithObject(k));
        if (g.NSJSONSerialization.isValidJSONObject(one)) {
          var data = g.NSJSONSerialization.dataWithJSONObjectOptionsError(one, 0);
          return { value: JSON.parse(String(g.NSString.alloc().initWithDataEncoding(data, 4)))[k] };
        }
      } catch (e) {}
      return { value: show(domain.objectForKey(k)), opaque: true };
    };
    switch (op) {
      case 'appId': return String(bundleId);
      case 'list': {
        var domain = defaults.persistentDomainForName(bundleId);
        var keys = domain ? domain.allKeys : null;
        var items = [];
        for (var i = 0; keys && i < keys.count; i++) {
          var k = String(keys.objectAtIndex(i));
          var item = typed(domain, k);
          items.push([k, item.opaque ? item.value : typeof item.value === 'string' ? item.value : JSON.stringify(item.value)]);
        }
        return items;
      }
      case 'set': {
        var own = defaults.persistentDomainForName(bundleId);
        var current = own && own.objectForKey(key) != null ? typed(own, key).value : null;
        if (typeof current === 'boolean' && (value === 'true' || value === 'false')) defaults.setBoolForKey(value === 'true', key);
        else if (typeof current === 'number' && isNumeric(value)) defaults.setDoubleForKey(Number(value), key);
        else defaults.setObjectForKey(value, key);
        defaults.synchronize();
        return true;
      }
      case 'remove': defaults.removeObjectForKey(key); defaults.synchronize(); return true;
      case 'clear': defaults.removePersistentDomainForName(bundleId); defaults.synchronize(); return true;
      case 'watch': {
        if (!g.__nsDevtoolsStorageObserver) {
          g.__nsDevtoolsStorageObserver = g.NSNotificationCenter.defaultCenter.addObserverForNameObjectQueueUsingBlock(
            g.NSUserDefaultsDidChangeNotification, null, g.NSOperationQueue.mainQueue, function () { notify(); });
        }
        return true;
      }
    }
    throw new Error('Unknown storage operation ' + op);
  }

  var app = null;
  try { app = com.tns.NativeScriptApplication.getInstance(); } catch (e) {}
  if (!app) {
    app = java.lang.Class.forName('android.app.ActivityThread')
      .getMethod('currentApplication', Array.create(java.lang.Class, 0))
      .invoke(null, Array.create(java.lang.Object, 0));
  }
  var context = app.getApplicationContext();
  var prefs = context.getSharedPreferences('prefs.db', 0);
  var read = function (k) {
    try { return ['string', prefs.getString(k, null)]; } catch (e) {}
    try { return ['boolean', prefs.getBoolean(k, false)]; } catch (e) {}
    try { return ['double', java.lang.Double.longBitsToDouble(prefs.getLong(k, 0))]; } catch (e) {}
    try { return ['int', prefs.getInt(k, 0)]; } catch (e) {}
    try { return ['float', prefs.getFloat(k, 0)]; } catch (e) {}
    try { return ['set', prefs.getStringSet(k, null)]; } catch (e) {}
    return ['unknown', null];
  };
  switch (op) {
    case 'appId': return String(context.getPackageName());
    case 'list': {
      var items = [];
      var it = prefs.getAll().keySet().iterator();
      while (it.hasNext()) {
        var k = String(it.next());
        var v = read(k)[1];
        items.push([k, v == null ? '' : String(v)]);
      }
      return items;
    }
    case 'set': {
      var type = prefs.contains(key) ? read(key)[0] : 'string';
      var n = Number(value);
      var editor = prefs.edit();
      if (type === 'boolean' && (value === 'true' || value === 'false')) editor.putBoolean(key, value === 'true');
      else if (type === 'double' && isNumeric(value)) editor.putLong(key, java.lang.Double.doubleToRawLongBits(n));
      else if (type === 'int' && isNumeric(value) && n === (n | 0)) editor.putInt(key, n);
      else if (type === 'float' && isNumeric(value)) editor.putFloat(key, n);
      else editor.putString(key, value);
      editor.apply();
      return true;
    }
    case 'remove': prefs.edit().remove(key).apply(); return true;
    case 'clear': prefs.edit().clear().apply(); notify(); return true;
    case 'watch': {
      if (!g.__nsDevtoolsStorageListener) {
        // SharedPreferences holds listeners weakly; the global keeps this one alive.
        g.__nsDevtoolsStorageListener = new android.content.SharedPreferences.OnSharedPreferenceChangeListener({
          onSharedPreferenceChanged: function () { notify(); },
        });
        prefs.registerOnSharedPreferenceChangeListener(g.__nsDevtoolsStorageListener);
      }
      return true;
    }
  }
  throw new Error('Unknown storage operation ' + op);
})`;

export function storageExpression(op: Op, key = '', value = ''): string {
  return `${APP_SCRIPT}(${JSON.stringify(op)}, ${JSON.stringify(key)}, ${JSON.stringify(value)}, ${JSON.stringify(BINDING)})`;
}

export class AppStorage {
  private readonly request: AppRequest;
  private readonly emit: Emit;
  private readonly fallbackAppId: string;
  private storageKey: string | null = null;
  /** The items the frontend last saw, so that app-side changes can be sent as item events. */
  private known: Map<string, string> | null = null;
  private changeTimer: NodeJS.Timeout | null = null;

  constructor(request: AppRequest, emit: Emit, fallbackAppId: string) {
    this.request = request;
    this.emit = emit;
    this.fallbackAppId = fallbackAppId;
  }

  static handles(method: string | undefined): boolean {
    return method === 'Storage.getStorageKey' || (method?.startsWith('DOMStorage.') ?? false);
  }

  async handle(method: string, params: Record<string, unknown> = {}): Promise<Reply> {
    try {
      return { result: await this.dispatch(method, params) };
    } catch (error) {
      return { error: { code: -32000, message: (error as Error).message } };
    }
  }

  /** True when the binding call was the app reporting a settings change. */
  onBindingCalled(params: { name?: string } | undefined): boolean {
    if (params?.name !== BINDING) return false;
    if (this.known && !this.changeTimer) {
      this.changeTimer = setTimeout(() => {
        this.changeTimer = null;
        void this.publishChanges();
      }, CHANGE_DEBOUNCE_MS);
    }
    return true;
  }

  dispose(): void {
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changeTimer = null;
    this.known = null;
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'Storage.getStorageKey':
        return { storageKey: await this.getStorageKey() };
      case 'DOMStorage.enable':
        await this.request('Runtime.addBinding', { name: BINDING });
        await this.run('watch');
        return {};
      case 'DOMStorage.disable':
        this.known = null;
        return {};
    }
    const storageId = (params.storageId ?? {}) as StorageId;
    if (!(await this.isAppStorage(storageId))) {
      if (method === 'DOMStorage.getDOMStorageItems') return { entries: [] };
      throw new Error('Only the app settings can be changed');
    }
    switch (method) {
      case 'DOMStorage.getDOMStorageItems': {
        const entries = await this.list();
        this.known = new Map(entries.map(([key, value]) => [key, value]));
        return { entries };
      }
      // The frontend only updates its view from the item events, as a browser sends them for its own edits too.
      case 'DOMStorage.setDOMStorageItem': {
        const key = String(params.key);
        const newValue = String(params.value);
        await this.run('set', key, newValue);
        this.applyChange(key, newValue);
        return {};
      }
      case 'DOMStorage.removeDOMStorageItem': {
        const key = String(params.key);
        await this.run('remove', key);
        this.applyChange(key, undefined);
        return {};
      }
      case 'DOMStorage.clear':
        await this.run('clear');
        if (this.known) {
          this.known.clear();
          this.emit('DOMStorage.domStorageItemsCleared', { storageId: this.ownStorageId() });
        }
        return {};
      default:
        throw new Error(`'${method}' wasn't found`);
    }
  }

  private async getStorageKey(): Promise<string> {
    if (!this.storageKey) {
      const appId = await this.run('appId').catch(() => null);
      this.storageKey = `app://${typeof appId === 'string' && appId ? appId : this.fallbackAppId}/`;
    }
    return this.storageKey;
  }

  private async isAppStorage({ storageKey, securityOrigin, isLocalStorage }: StorageId): Promise<boolean> {
    if (isLocalStorage === false) return false;
    const own = await this.getStorageKey();
    return storageKey === own || securityOrigin === own.replace(/\/$/, '');
  }

  private async list(): Promise<[string, string][]> {
    const items = await this.run('list');
    if (!Array.isArray(items)) throw new Error('The app returned no settings');
    return items.map(([key, value]) => [String(key), String(value)] as [string, string]).sort(([a], [b]) => a.localeCompare(b));
  }

  private ownStorageId(): StorageId {
    return { storageKey: this.storageKey ?? undefined, isLocalStorage: true };
  }

  private applyChange(key: string, newValue: string | undefined): void {
    const known = this.known;
    if (!known) return;
    const storageId = this.ownStorageId();
    const oldValue = known.get(key);
    if (newValue === undefined) {
      if (known.delete(key)) this.emit('DOMStorage.domStorageItemRemoved', { storageId, key });
    } else if (oldValue === undefined) {
      known.set(key, newValue);
      this.emit('DOMStorage.domStorageItemAdded', { storageId, key, newValue });
    } else if (oldValue !== newValue) {
      known.set(key, newValue);
      this.emit('DOMStorage.domStorageItemUpdated', { storageId, key, oldValue, newValue });
    }
  }

  private async publishChanges(): Promise<void> {
    const before = this.known;
    if (!before || !this.storageKey) return;
    let entries: [string, string][];
    try {
      entries = await this.list();
    } catch {
      return;
    }
    if (this.known !== before) return;
    const storageId = this.ownStorageId();
    const after = new Map(entries);
    if (after.size === 0 && before.size > 0) {
      this.emit('DOMStorage.domStorageItemsCleared', { storageId });
    } else {
      for (const key of before.keys()) {
        if (!after.has(key)) this.emit('DOMStorage.domStorageItemRemoved', { storageId, key });
      }
      for (const [key, newValue] of after) {
        const oldValue = before.get(key);
        if (oldValue === undefined) this.emit('DOMStorage.domStorageItemAdded', { storageId, key, newValue });
        else if (oldValue !== newValue) this.emit('DOMStorage.domStorageItemUpdated', { storageId, key, oldValue, newValue });
      }
    }
    this.known = after;
  }

  private async run(op: Op, key?: string, value?: string): Promise<unknown> {
    const response = await this.request('Runtime.evaluate', {
      expression: storageExpression(op, key, value),
      returnByValue: true,
      silent: true,
    });
    if (response.error) throw new Error(response.error.message);
    const { result, exceptionDetails } = (response.result ?? {}) as {
      result?: { value?: unknown };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description?.split('\n')[0] ?? exceptionDetails.text ?? 'The app threw');
    }
    return result?.value;
  }
}
