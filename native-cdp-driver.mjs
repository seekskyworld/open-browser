import { EventEmitter } from 'node:events';

/**
 * Small direct-CDP page driver.
 *
 * The driver deliberately depends on a transport. A transport only needs
 * `send(method, params, sessionId)` and may be backed by
 * the Node WebSocket client, a native host, or a test double.  This keeps the
 * browser protocol layer replaceable while the service migrates callers one
 * capability at a time.
 */

const PAGE_TARGET_TYPES = new Set(['page', 'webview']);

function transportCall(transport, method, params = {}, sessionId, options) {
  if (typeof transport?.send === 'function') return transport.send(method, params, sessionId, options);
  if (typeof transport?.request === 'function') return transport.request(method, params, sessionId, options);
  throw new TypeError('A direct CDP transport with send() or request() is required');
}

function cdpError(method, error) {
  const message = error?.message || String(error);
  const staleNode = method === 'DOM.resolveNode' && /does not belong to the document|node with given id/i.test(message);
  return Object.assign(new Error(`CDP ${method} failed: ${message}`), {
    code: staleNode ? 'stale_ref' : (typeof error?.code === 'string' ? error.code : 'cdp_error'),
    method,
    cause: error,
  });
}

function valueOfAxField(field) {
  if (field && typeof field === 'object' && 'value' in field) return field.value;
  return field;
}

function axProperties(node) {
  const output = {};
  for (const item of node.properties || []) {
    const name = item.name;
    if (!name) continue;
    output[name] = valueOfAxField(item.value);
  }
  if (node.value !== undefined) output.value = valueOfAxField(node.value);
  return output;
}

function quadCenter(quad) {
  if (!Array.isArray(quad) || quad.length < 8) return null;
  const xs = [quad[0], quad[2], quad[4], quad[6]].map(Number);
  const ys = [quad[1], quad[3], quad[5], quad[7]].map(Number);
  if (xs.some(Number.isNaN) || ys.some(Number.isNaN)) return null;
  return {
    x: (Math.min(...xs) + Math.max(...xs)) / 2,
    y: (Math.min(...ys) + Math.max(...ys)) / 2,
  };
}

/** A single attached Chromium target controlled through raw CDP. */
export class NativeCdpPage extends EventEmitter {
  constructor(manager, targetId, sessionId, targetInfo = {}) {
    super();
    this.manager = manager;
    this.transport = manager.transport;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.targetInfo = targetInfo;
    this.closed = false;
    this.executionContextId = undefined;
    this.documentGeneration = 0;
    this.pageEventsEnabled = false;
    this.runtimeEventsEnabled = false;
    this.frameContexts = new Map();
    let pointer = {x:0, y:0};
    this.mouse = {
      move: (x, y) => { pointer = {x, y}; return this.send('Input.dispatchMouseEvent', {type:'mouseMoved', x, y}); },
      down: ({button = 'left', clickCount = 1} = {}) => this.send('Input.dispatchMouseEvent', {type:'mousePressed', ...pointer, button, clickCount}),
      up: ({button = 'left', clickCount = 1} = {}) => this.send('Input.dispatchMouseEvent', {type:'mouseReleased', ...pointer, button, clickCount}),
      click: async (x, y, {button = 'left', clickCount = 1} = {}) => {
        await this.mouse.move(x, y);
        await this.mouse.down({button, clickCount});
        await this.mouse.up({button, clickCount});
      },
      wheel: (deltaX = 0, deltaY = 0) => this.send('Input.dispatchMouseEvent', {type:'mouseWheel', ...pointer, deltaX, deltaY}),
    };
    this.keyboard = {
      down: key => this.keyEvent('keyDown', key),
      up: key => this.keyEvent('keyUp', key),
      insertText: text => this.send('Input.insertText', {text}),
    };
  }

  async send(method, params = {}, options) {
    if (this.closed) throw Object.assign(new Error('Target is closed'), {code: 'target_closed'});
    try {
      return await transportCall(this.transport, method, params, this.sessionId, options);
    } catch (error) {
      throw cdpError(method, error);
    }
  }

  async enablePageEvents(options) {
    if (this.pageEventsEnabled) return;
    await this.send('Page.enable', {}, options);
    await this.send('Page.setLifecycleEventsEnabled', {enabled: true}, options).catch(() => {});
    this.pageEventsEnabled = true;
  }

  async enableRuntimeEvents(options) {
    if (this.runtimeEventsEnabled) return;
    await this.send('Runtime.enable', {}, options);
    this.runtimeEventsEnabled = true;
  }

  waitForEvent(method, {timeout = 10_000} = {}) {
    if (typeof method !== 'string' || !method) throw new TypeError('method must be a non-empty string');
    return new Promise((resolve, reject) => {
      let timer;
      const listener = event => {
        if (event?.method !== method) return;
        cleanup();
        resolve(event.params || {});
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.off('cdpEvent', listener);
      };
      this.on('cdpEvent', listener);
      timer = setTimeout(() => {
        cleanup();
        reject(Object.assign(new Error(`Timed out waiting for ${method}`), {code: 'navigation_timeout'}));
      }, timeout);
    });
  }

  async info() {
    const result = await this.send('Target.getTargetInfo');
    this.targetInfo = result.targetInfo || this.targetInfo;
    return this.targetInfo;
  }

  async navigate(url) {
    if (typeof url !== 'string' || !/^(?:https?|chrome-extension|chrome|about|data):/i.test(url)) {
      throw Object.assign(new TypeError('navigate requires an HTTP(S), extension, data or internal browser URL'), {code: 'invalid_url'});
    }
    const result = await this.send('Page.navigate', {url});
    if (result?.frameId) this.mainFrameId = result.frameId;
    return result;
  }

  async title() {
    return this.evaluate('document.title');
  }

  async keyEvent(type, key) {
    if (typeof key !== 'string' || !key) throw new TypeError('key must be a non-empty string');
    const special = {
      Enter: {key:'Enter',code:'Enter',keyCode:13}, Tab:{key:'Tab',code:'Tab',keyCode:9},
      Escape:{key:'Escape',code:'Escape',keyCode:27}, Backspace:{key:'Backspace',code:'Backspace',keyCode:8},
      Delete:{key:'Delete',code:'Delete',keyCode:46}, ArrowLeft:{key:'ArrowLeft',code:'ArrowLeft',keyCode:37},
      ArrowRight:{key:'ArrowRight',code:'ArrowRight',keyCode:39}, ArrowUp:{key:'ArrowUp',code:'ArrowUp',keyCode:38},
      ArrowDown:{key:'ArrowDown',code:'ArrowDown',keyCode:40}, Space:{key:' ',code:'Space',keyCode:32},
      Home:{key:'Home',code:'Home',keyCode:36}, End:{key:'End',code:'End',keyCode:35},
      Shift:{key:'Shift',code:'ShiftLeft',keyCode:16}, Control:{key:'Control',code:'ControlLeft',keyCode:17},
      Alt:{key:'Alt',code:'AltLeft',keyCode:18}, Meta:{key:'Meta',code:'MetaLeft',keyCode:91},
    }[key] || (/^[0-9]$/.test(key)
      ? {key, code:`Digit${key}`, keyCode:key.charCodeAt(0)}
      : {key, code:key.length === 1 ? `Key${key.toUpperCase()}` : key, keyCode:key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0});
    await this.send('Input.dispatchKeyEvent', {type, ...special, windowsVirtualKeyCode:special.keyCode});
    return {key};
  }

  async evaluate(expression, {awaitPromise = false, returnByValue = true, userGesture = false} = {}) {
    if (typeof expression !== 'string' || !expression.trim()) throw new TypeError('expression must be a non-empty string');
    const result = await this.send('Runtime.evaluate', {
      expression, awaitPromise, returnByValue, userGesture,
    });
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Evaluation failed';
      throw Object.assign(new Error(description), {code: 'evaluation_failed', details: result.exceptionDetails});
    }
    return result.result?.value;
  }

  async evaluateIsolated(expression, options = {}) {
    return this.evaluateIsolatedInFrame(this.mainFrameId, expression, options);
  }

  async frameTree() {
    const result = await this.send('Page.getFrameTree');
    const tree = result.frameTree;
    if (tree?.frame?.id) this.mainFrameId = tree.frame.id;
    return tree;
  }

  async evaluateIsolatedInFrame(frameId, expression, options = {}) {
    if (frameId !== undefined && (typeof frameId !== 'string' || !frameId)) throw new TypeError('frameId is required');
    if (!frameId) {
      const tree = await this.send('Page.getFrameTree');
      frameId = tree.frameTree?.frame?.id;
    }
    if (!frameId) throw Object.assign(new Error('Frame is unavailable'), {code: 'target_unavailable'});
    const contextKey = frameId;
    const context = this.frameContexts.get(contextKey) || await this.send('Page.createIsolatedWorld', {
      frameId, worldName: 'open-browser-native-driver-' + frameId, grantUniveralAccess: false,
    }).then(world => world.executionContextId);
    this.frameContexts.set(contextKey, context);
    let result;
    try {
      result = await this.send('Runtime.evaluate', {
        expression, contextId: context,
        awaitPromise: options.awaitPromise ?? false,
        returnByValue: options.returnByValue ?? true,
        userGesture: options.userGesture ?? false,
      });
    } catch (error) {
      // Renderer replacement invalidates executionContextId without always
      // emitting a frame event before the next command. Recreate it once on
      // the next call so recovery does not depend on a stale frame object.
      if (/context with specified id|execution context was destroyed|cannot find context/i.test(String(error?.message))) {
        this.frameContexts.delete(contextKey);
        const retry = await this.#evaluateIsolatedFresh(expression, options, frameId);
        return retry;
      }
      throw error;
    }
    if (result.exceptionDetails) {
      this.frameContexts.delete(contextKey);
      const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Evaluation failed';
      throw Object.assign(new Error(description), {code: 'evaluation_failed', details: result.exceptionDetails});
    }
    return result.result?.value;
  }

  async #evaluateIsolatedFresh(expression, options = {}, frameId = undefined) {
    if (!frameId) {
      const tree = await this.send('Page.getFrameTree');
      frameId = tree.frameTree?.frame?.id;
    }
    if (!frameId) throw Object.assign(new Error('Frame is unavailable'), {code:'target_unavailable'});
    const world = await this.send('Page.createIsolatedWorld', {
      frameId, worldName: 'open-browser-native-driver-' + Date.now(), grantUniveralAccess: false,
    });
    this.frameContexts.set(frameId, world.executionContextId);
    const result = await this.send('Runtime.evaluate', {
      expression, contextId: world.executionContextId,
      awaitPromise: options.awaitPromise ?? false,
      returnByValue: options.returnByValue ?? true,
      userGesture: options.userGesture ?? false,
    });
    if (result.exceptionDetails) {
      this.frameContexts.delete(frameId);
      const description = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Evaluation failed';
      throw Object.assign(new Error(description), {code:'evaluation_failed', details:result.exceptionDetails});
    }
    return result.result?.value;
  }

  invalidateExecutionContext() {
    this.executionContextId = undefined;
    this.frameContexts.clear();
    this.documentGeneration++;
  }

  /**
   * Return a compact semantic tree from Chromium's accessibility domain.
   * `backendDOMNodeId` is retained as the native ref. It is invalidated by
   * navigation or a renderer replacement, so callers must scope it to a page
   * snapshot and re-observe after a document change.
   */
  async snapshot({root = undefined, interestingOnly = false} = {}) {
    let result;
    if (root === undefined) {
      result = await this.send('Accessibility.getFullAXTree', {interestingOnly});
    } else {
      const backendNodeId = Number(root);
      if (!Number.isSafeInteger(backendNodeId) || backendNodeId < 1)
        throw new TypeError('root must be a positive backend DOM node id');
      result = await this.send('Accessibility.getPartialAXTree', {
        backendNodeId, fetchRelatives: true, interestingOnly,
      });
    }
    const nodes = (result.nodes || []).map(node => {
      const role = valueOfAxField(node.role);
      const name = valueOfAxField(node.name);
      return {
        ref: node.backendDOMNodeId === undefined ? undefined : String(node.backendDOMNodeId),
        nodeId: node.nodeId,
        backendDOMNodeId: node.backendDOMNodeId,
        role: role === undefined ? undefined : String(role),
        name: name === undefined ? '' : String(name),
        properties: axProperties(node),
        childIds: Array.isArray(node.childIds) ? [...node.childIds] : [],
        ...(node.frameId ? {frameId: node.frameId} : {}),
      };
    }).filter(node => node.role !== undefined || node.name);
    return {targetId: this.targetId, sessionId: this.sessionId, nodes};
  }

  async document() {
    const result = await this.send('DOM.getDocument', {depth: -1, pierce: true});
    return result.root;
  }

  // Resolve a DOM object through the renderer and retain only its backend
  // node id.  This is used for controls represented by native HTML semantics
  // that Chromium's accessibility tree exposes without an actionable node,
  // such as a visible label associated with a hidden checkbox.
  async backendNodeForExpression(expression) {
    await this.send('DOM.enable').catch(() => {});
    const evaluated = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: false,
      awaitPromise: false,
    });
    const objectId = evaluated.result?.objectId;
    if (!objectId) return undefined;
    try {
      const described = await this.send('DOM.describeNode', {objectId});
      return described.node?.backendNodeId;
    } finally {
      await this.send('Runtime.releaseObject', {objectId}).catch(() => {});
    }
  }

  async boxFor(backendNodeId) {
    return this.#boxFor(backendNodeId);
  }

  async callNode(backendNodeId, functionDeclaration, value, options = {}) {
    return this.#callNode(backendNodeId, functionDeclaration, value, options);
  }

  async #boxFor(backendNodeId) {
    const result = await this.send('DOM.getBoxModel', {backendNodeId: Number(backendNodeId)});
    const model = result.model;
    const center = quadCenter(model?.content || model?.border);
    if (!center) throw Object.assign(new Error('Node has no visible box'), {code: 'target_not_actionable'});
    return center;
  }

  async click(backendNodeId, {button = 'left', clickCount = 1, eventPage = this} = {}) {
    await this.send('DOM.scrollIntoViewIfNeeded', {backendNodeId: Number(backendNodeId)}).catch(error => {
      if (!/method not found|unknown command|unexpected method/i.test(String(error?.message))) throw error;
    });
    const point = await this.#boxFor(backendNodeId);
    const resolved = await this.send('DOM.resolveNode', {backendNodeId: Number(backendNodeId)}).catch(() => null);
    if (resolved?.object?.objectId) {
      try {
        const hit = await this.send('Runtime.callFunctionOn', {
          objectId: resolved.object.objectId,
          functionDeclaration: `function(point) {
            const hit = document.elementFromPoint(point.x, point.y);
            if (!hit || hit === this || this.contains(hit)) return null;
            const bounds = hit.getBoundingClientRect();
            const dialog = hit.closest?.('dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"]');
            const targetBounds = this.getBoundingClientRect();
            return {element: hit.localName || 'other', inDialog: !!dialog,
              targetBounds: {x: targetBounds.x, y: targetBounds.y, width: targetBounds.width, height: targetBounds.height},
              cause: dialog ? 'foreground_dialog' : 'element_intercepts_pointer',
              nextAction: dialog ? 'inspect_dialog' : 'observe_target',
              obstructionBounds: {x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height},
              ...(dialog && (() => { const dialogBounds = dialog.getBoundingClientRect(); return {
                dialogBounds: {x: dialogBounds.x, y: dialogBounds.y, width: dialogBounds.width, height: dialogBounds.height},
              }; })())};
          }`,
          arguments: [{value: point}], returnByValue: true,
        });
        if (hit.result?.value && typeof hit.result.value === 'object') throw Object.assign(new Error('Target is obscured'), {
          code: 'target_obscured',
          obstruction: hit.result.value,
        });
      } finally {
        await this.send('Runtime.releaseObject', {objectId: resolved.object.objectId}).catch(() => {});
      }
    }
    // Background tabs in Chromium can stall Input.dispatchMouseEvent(mouseMoved)
    // for ~5s until a compositor frame ack times out unless Blink focus is
    // emulated for this WebContents. Emulated focus stays isolated to this page
    // and never steals OS or active-tab focus.
    const emulatedFocus = await this.send('Emulation.setFocusEmulationEnabled', {enabled: true})
      .then(() => true, () => false);
    let dialogListener;
    let dialogTriggered = false;
    try {
      await this.send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point, button: 'none'});
      const dialogOpened = new Promise(resolve => {
        dialogListener = event => {
          if (event?.method === 'Page.javascriptDialogOpening') {
            dialogTriggered = true;
            resolve();
          }
        };
        eventPage.on('cdpEvent', dialogListener);
      });
      let pressedError;
      const pressed = this.send('Input.dispatchMouseEvent', {type: 'mousePressed', ...point, button, clickCount})
        .catch(error => { pressedError = error; throw error; })
        .catch(() => {});
      // A modal dialog can hold the pressed command open until it is answered.
      // Do not wait for that response before giving the dialog event a chance to
      // arrive on the observer session.
      const result = await Promise.race([
        dialogOpened.then(() => 'dialog'),
        pressed.then(() => 'pressed'),
        new Promise(resolve => setTimeout(() => resolve('timeout'), 200)),
      ]);
      if (result === 'dialog') {
        pressed.catch(() => {});
        return {point, backendNodeId: Number(backendNodeId), dialog: true};
      }
      if (pressedError) throw pressedError;
      let releasedError;
      const released = this.send('Input.dispatchMouseEvent', {type: 'mouseReleased', ...point, button, clickCount})
        .catch(error => { releasedError = error; });
      // A renderer can report the modal only after the pressed/released command
      // pair has completed. Keep the listener alive through that turn so the
      // dialog controller receives the event instead of treating the click as a
      // normal completed action.
      await Promise.race([dialogOpened, released, new Promise(resolve => setTimeout(resolve, 200))]);
      if (dialogTriggered) return {point, backendNodeId: Number(backendNodeId), dialog: true};
      if (releasedError) throw releasedError;
      return {point, backendNodeId: Number(backendNodeId)};
    } finally {
      if (dialogListener) eventPage.off('cdpEvent', dialogListener);
      if (emulatedFocus && this === eventPage && !dialogTriggered) {
        await this.send('Emulation.setFocusEmulationEnabled', {enabled: false}).catch(() => {});
      }
    }
  }

  async hover(backendNodeId) {
    const point = await this.#boxFor(backendNodeId);
    await this.send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
    return {point, backendNodeId: Number(backendNodeId)};
  }

  async scroll(backendNodeId, deltaX = 0, deltaY = 0) {
    const point = await this.#boxFor(backendNodeId);
    await this.send('Input.dispatchMouseEvent', {type: 'mouseWheel', ...point, deltaX, deltaY});
    return {point, backendNodeId: Number(backendNodeId)};
  }

  async press(backendNodeId, key) {
    if (typeof key !== 'string' || !key) throw new TypeError('key must be a non-empty string');
    const point = await this.#boxFor(backendNodeId);
    // Keyboard events target the focused renderer element.  A native CDP
    // backend node is not automatically focused by moving the pointer, so
    // focus it explicitly before dispatching the key sequence.
    await this.send('DOM.focus', {backendNodeId: Number(backendNodeId)}).catch(() => {});
    const special = {
      Enter: {key: 'Enter', code: 'Enter', keyCode: 13},
      Tab: {key: 'Tab', code: 'Tab', keyCode: 9},
      Escape: {key: 'Escape', code: 'Escape', keyCode: 27},
      Backspace: {key: 'Backspace', code: 'Backspace', keyCode: 8},
      Delete: {key: 'Delete', code: 'Delete', keyCode: 46},
      ArrowLeft: {key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37},
      ArrowRight: {key: 'ArrowRight', code: 'ArrowRight', keyCode: 39},
      ArrowUp: {key: 'ArrowUp', code: 'ArrowUp', keyCode: 38},
      ArrowDown: {key: 'ArrowDown', code: 'ArrowDown', keyCode: 40},
    }[key] || {key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, keyCode: key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0};
    await this.send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...point});
    await this.send('Input.dispatchKeyEvent', {type: 'keyDown', ...special});
    if (key.length === 1) await this.send('Input.dispatchKeyEvent', {type: 'char', text: key, ...special});
    await this.send('Input.dispatchKeyEvent', {type: 'keyUp', ...special});
    return {backendNodeId: Number(backendNodeId), key};
  }

  async fill(backendNodeId, value) {
    if (!Number.isInteger(Number(backendNodeId))) throw new TypeError('backendNodeId must be an integer');
    if (typeof value !== 'string') throw new TypeError('value must be a string');
    const resolved = await this.send('DOM.resolveNode', {backendNodeId: Number(backendNodeId)});
    const objectId = resolved.object?.objectId;
    if (!objectId) throw Object.assign(new Error('Node could not be resolved'), {code: 'stale_ref'});
    try {
      const result = await this.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function(nextValue) {
          const node = this;
          if (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node.isContentEditable))
            throw new Error('Target is not editable');
          if (node.isContentEditable) node.textContent = nextValue;
          else {
            const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')?.set;
            if (setter) setter.call(node, nextValue); else node.value = nextValue;
          }
          node.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:'insertText', data:nextValue}));
          node.dispatchEvent(new Event('change', {bubbles:true}));
          return true;
        }`,
        arguments: [{value: value}],
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (result.exceptionDetails) {
        try {
          await this.click(backendNodeId);
          await this.send('Input.insertText', {text: value}).catch(() => {});
          await this.send('Runtime.evaluate', {expression: `(() => { const node = document.activeElement; if (!node) return false; const value = ${JSON.stringify(value)}; const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')?.set; if (setter) setter.call(node, value); else if ('value' in node) node.value = value; node.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:'insertText', data:value})); node.dispatchEvent(new Event('change', {bubbles:true})); return true; })()`, returnByValue:true, userGesture:true});
          return {backendNodeId: Number(backendNodeId), value};
        } catch {
          throw Object.assign(new Error(result.exceptionDetails.text || 'Fill failed'), {code: 'fill_failed'});
        }
      }
      return {backendNodeId: Number(backendNodeId), value};
    } finally {
      await this.send('Runtime.releaseObject', {objectId}).catch(() => {});
    }
  }

  async selectOption(backendNodeId, value) {
    if (typeof value !== 'string') throw new TypeError('value must be a string');
    return this.#callNode(backendNodeId, `function(nextValue) {
      if (!(this instanceof HTMLSelectElement)) throw new Error('Target is not a select');
      const option = [...this.options].find(item => item.value === nextValue);
      if (!option) throw new Error('Select option was not found');
      this.value = nextValue;
      this.dispatchEvent(new Event('input', {bubbles:true}));
      this.dispatchEvent(new Event('change', {bubbles:true}));
      return true;
    }`, value);
  }

  async setChecked(backendNodeId, checked) {
    if (typeof checked !== 'boolean') throw new TypeError('checked must be boolean');
    return this.#callNode(backendNodeId, `function(nextChecked) {
      const node = this.control ?? this;
      if (!(node instanceof HTMLInputElement) || !['checkbox','radio'].includes(node.type)) throw new Error('Target is not checkable');
      if (node.checked !== nextChecked) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set;
        setter?.call(node, nextChecked);
        node.dispatchEvent(new Event('input', {bubbles:true}));
        node.dispatchEvent(new Event('change', {bubbles:true}));
      }
      return node.checked;
    }`, checked);
  }

  async #callNode(backendNodeId, functionDeclaration, value, options = {}) {
    const resolved = await this.send('DOM.resolveNode', {backendNodeId: Number(backendNodeId)});
    const objectId = resolved.object?.objectId;
    if (!objectId) throw Object.assign(new Error('Node could not be resolved'), {code: 'stale_ref'});
    try {
      const result = await this.send('Runtime.callFunctionOn', {
        objectId, functionDeclaration, arguments: [{value}], awaitPromise: true, returnByValue: true,
        userGesture: options.userGesture ?? true,
      });
      if (result.exceptionDetails) throw Object.assign(new Error(result.exceptionDetails.text || 'Node operation failed'), {code: 'native_action_failed'});
      return result.result?.value;
    } finally {
      await this.send('Runtime.releaseObject', {objectId}).catch(() => {});
    }
  }

  async waitForText(text, {timeoutMs = 5000, pollMs = 50} = {}) {
    if (typeof text !== 'string' || !text) throw new TypeError('text must be a non-empty string');
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new RangeError('timeoutMs must be between 1 and 120000');
    const expression = `(() => document.body?.innerText?.includes(${JSON.stringify(text)}) === true)()`;
    const deadline = Date.now() + timeoutMs;
    do {
      if (await this.evaluate(expression)) return true;
      await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now()))));
    } while (Date.now() < deadline);
    throw Object.assign(new Error('Text was not found before the timeout'), {code: 'wait_timeout'});
  }

  async nodeValue(backendNodeId, functionDeclaration) {
    return this.#callNode(backendNodeId, functionDeclaration, undefined, {userGesture: false});
  }

  async drag(sourceNodeId, destinationNodeId) {
    await this.send('DOM.scrollIntoViewIfNeeded', {backendNodeId: Number(sourceNodeId)}).catch(() => {});
    await this.send('DOM.scrollIntoViewIfNeeded', {backendNodeId: Number(destinationNodeId)}).catch(() => {});
    const source = await this.#boxFor(sourceNodeId);
    const destination = await this.#boxFor(destinationNodeId);
    await this.send('Input.dispatchMouseEvent', {type:'mouseMoved', ...source});
    await this.send('Input.dispatchMouseEvent', {type:'mousePressed', ...source, button:'left', clickCount:1});
    await this.send('Input.dispatchMouseEvent', {type:'mouseMoved', ...destination, button:'left', buttons:1});
    await this.send('Input.dispatchMouseEvent', {type:'mouseReleased', ...destination, button:'left', clickCount:1});
    return {source, destination, sourceNodeId:Number(sourceNodeId), destinationNodeId:Number(destinationNodeId)};
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await transportCall(this.transport, 'Target.closeTarget', {targetId: this.targetId});
    this.manager.pages.delete(this.targetId);
  }
}

/** Discovers and attaches page targets through a direct CDP transport. */
export class NativeTargetManager {
  constructor(transport) {
    if (!transport) throw new TypeError('transport is required');
    this.transport = transport;
    this.pages = new Map();
    this.attaching = new Map();
    this.attached = new Map();
    this.framePages = new Map();
  }

  /**
   * Apply browser-level target lifecycle events to the attached page cache.
   * CDP sessions are scoped to a target and become invalid as soon as a
   * renderer is closed or detached. Keeping the stale page object here makes
   * the next action fail with a generic protocol error and prevents recovery
   * from attaching a fresh session. The direct connection forwards events to
   * this method without coupling the manager to a particular WebSocket class.
   */
  handleEvent(event = {}) {
    const method = event.method;
    const params = event.params || {};
    if (method === 'Target.attachedToTarget' && params.sessionId) {
      this.attached.set(params.sessionId, {targetId: params.targetInfo?.targetId, targetInfo: params.targetInfo || {}});
      if (params.targetInfo?.type !== 'page') void this.#indexFrameSession(params.sessionId, params.targetInfo).catch(() => {});
      return;
    }
    if (event.sessionId) {
      const page = [...this.pages.values(), ...this.framePages.values()].find(candidate => candidate.sessionId === event.sessionId);
      if (page) {
        if (method === 'Page.frameNavigated' && !params.frame?.parentId) {
          page.documentGeneration++;
          page.executionContextId = undefined;
          page.targetInfo = mergeTargetInfo(page.targetInfo, params.frame?.url ? {url: params.frame.url} : {});
        }
        page.emit('cdpEvent', event);
        return true;
      }
    }
    if (method === 'Target.targetDestroyed' && params.targetId) {
      const page = this.pages.get(params.targetId);
      if (page) {
        page.closed = true;
        this.pages.delete(params.targetId);
      }
      return;
    }
    if (method === 'Target.targetInfoChanged' && params.targetInfo?.targetId) {
      const page = this.pages.get(params.targetInfo.targetId);
      if (page) page.targetInfo = mergeTargetInfo(page.targetInfo, params.targetInfo);
      return;
    }
    if (method === 'Target.detachedFromTarget' && params.sessionId) {
      this.attached.delete(params.sessionId);
      for (const [frameId, page] of this.framePages) if (page.sessionId === params.sessionId) this.framePages.delete(frameId);
      for (const [targetId, page] of this.pages) {
        if (page.sessionId !== params.sessionId) continue;
        page.closed = true;
        this.pages.delete(targetId);
        break;
      }
      return;
    }
  }

  async #indexFrameSession(sessionId, targetInfo = {}) {
    const page = new NativeCdpPage(this, targetInfo.targetId || '', sessionId, targetInfo);
    const tree = await page.frameTree();
    const frameId = tree?.frame?.id;
    if (frameId) this.framePages.set(frameId, page);
  }

  pageForFrame(frameId) {
    const page = this.framePages.get(frameId);
    return page && !page.closed ? page : undefined;
  }

  async listTargets() {
    const result = await transportCall(this.transport, 'Target.getTargets', {});
    return (result.targetInfos || []).filter(target => PAGE_TARGET_TYPES.has(target.type));
  }

  async listAllTargets() {
    const result = await transportCall(this.transport, 'Target.getTargets', {});
    return result.targetInfos || [];
  }

  async pagesList() {
    return this.listTargets();
  }

  async attach(targetId) {
    if (typeof targetId !== 'string' || !targetId) throw new TypeError('targetId is required');
    const existing = this.pages.get(targetId);
    if (existing && !existing.closed) return existing;
    const pending = this.attaching.get(targetId);
    if (pending) return pending;
    const promise = (async () => {
      const result = await transportCall(this.transport, 'Target.attachToTarget', {targetId, flatten: true});
      if (!result.sessionId) throw Object.assign(new Error('Chromium did not return a sessionId'), {code: 'target_unavailable'});
      const targetInfo = (await this.listTargets()).find(target => target.targetId === targetId) || {targetId};
      const page = new NativeCdpPage(this, targetId, result.sessionId, targetInfo);
      this.pages.set(targetId, page);
      return page;
    })();
    this.attaching.set(targetId, promise);
    try { return await promise; }
    finally { if (this.attaching.get(targetId) === promise) this.attaching.delete(targetId); }
  }

  // Attach a short-lived second session for commands that can block their
  // originating CDP request, such as JavaScript dialogs. Chromium delivers
  // Page.javascriptDialogOpening on the already-enabled observer session while
  // the input session remains blocked until the dialog is answered.
  async attachTransient(targetId) {
    if (typeof targetId !== 'string' || !targetId) throw new TypeError('targetId is required');
    const result = await transportCall(this.transport, 'Target.attachToTarget', {targetId, flatten: true});
    if (!result.sessionId) throw Object.assign(new Error('Chromium did not return a sessionId'), {code: 'target_unavailable'});
    const targetInfo = (await this.listTargets()).find(target => target.targetId === targetId) || {targetId};
    return new NativeCdpPage(this, targetId, result.sessionId, targetInfo);
  }

  async detachTransient(page) {
    if (!page?.sessionId) return;
    page.closed = true;
    await transportCall(this.transport, 'Target.detachFromTarget', {sessionId: page.sessionId}).catch(() => {});
  }

  async attachAny(targetId) {
    return this.attach(targetId);
  }

  async attachFirst({url} = {}) {
    const targets = await this.listTargets();
    const target = targets.find(item => url === undefined || item.url === url);
    if (!target) throw Object.assign(new Error('No matching page target'), {code: 'target_not_found'});
    return this.attach(target.targetId);
  }

  async detach(page) {
    if (!page || page.manager !== this) throw new TypeError('page must belong to this manager');
    if (page.closed) return;
    await transportCall(this.transport, 'Target.detachFromTarget', {sessionId: page.sessionId});
    page.closed = true;
    this.pages.delete(page.targetId);
  }

  async close() {
    await Promise.all([...this.pages.values()].map(page => this.detach(page).catch(() => {})));
    this.pages.clear();
    this.framePages.clear();
    this.attached.clear();
  }
}

function mergeTargetInfo(previous = {}, next = {}) {
  return {
    ...previous,
    ...next,
    ...(next.url ? {url: next.url} : previous.url ? {url: previous.url} : {}),
  };
}

export function createNativeTargetManager(transport) {
  return new NativeTargetManager(transport);
}
