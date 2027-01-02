export function validExtraction(input) {
  if(!input || typeof input!=='object' || Array.isArray(input)) return false;
  const {mode,index=0,limit=100}=input;
  return Object.keys(input).every(k=>['mode','index','limit','scope','row','column','offset'].includes(k)) &&
    ['table','list','article','form'].includes(mode) &&
    (input.scope===undefined || ['active','background','all'].includes(input.scope)) &&
    ['row','column','offset'].every(k=>input[k]===undefined || (Number.isSafeInteger(input[k]) && input[k]>=0)) &&
    Number.isSafeInteger(index) && index>=0 &&
    Number.isInteger(limit) && limit>=1 && limit<=100;
}

export function inspectDocument(options = {}) {
  const textOnly = options === true || options.textOnly;
  if (options.origins && (!options.origins.includes(self.origin) || !options.origins.includes(location.origin))) return null;
  const excluded = '[aria-hidden="true" i],[inert],[data-open-browser-private]';
  // closest() stops at a shadow boundary. Walk the composed ancestry so a
  // private or inert host also protects its projected and shadow children.
  function composedMatch(el, selector) {
    for(let node=el;node;node=node.assignedSlot || node.parentElement || node.getRootNode().host)
      if(node.matches(selector)) return true;
    return false;
  }
  const visible = node => node.checkVisibility({visibilityProperty:true,opacityProperty:true}) &&
    node.getClientRects().length>0 && !composedMatch(node,excluded);
  const disabled = node => node.matches(':disabled') || composedMatch(node,'[aria-disabled="true" i]');
  // Styled native dropdowns can put an opacity-zero select over a painted
  // sibling. Keep the real select as the target, never expose the face's text.
  function styledSelect(el) {
    if (!(el instanceof HTMLSelectElement) || el.multiple || el.size > 1 ||
        disabled(el) || composedMatch(el,excluded) || getComputedStyle(el).opacity !== '0' ||
        !el.checkVisibility({visibilityProperty:true})) return false;
    const label = el.parentElement;
    if (!(label instanceof HTMLLabelElement) || label.control !== el || !visible(label)) return false;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width/2, y = r.top + r.height/2;
    if (!r.width || !r.height || el.getRootNode().elementFromPoint(x,y) !== el) return false;
    return Array.from(label.children).some(face => {
      if (face === el || face.matches('input,textarea,select,button,[inert],[data-open-browser-private]') ||
          !face.checkVisibility({visibilityProperty:true,opacityProperty:true}) || !face.innerText?.trim()) return false;
      const b = face.getBoundingClientRect();
      return b.left < x && x < b.right && b.top < y && y < b.bottom;
    });
  }
  if (options.selectTarget instanceof HTMLSelectElement) return styledSelect(options.selectTarget);
  const visibleControl = el => visible(el) || styledSelect(el);
  const region = options.region;
  function intersects(el) {
    if(!region) return true;
    const r=el.getBoundingClientRect();
    return r.right>region.x && r.left<region.x+region.width && r.bottom>region.y && r.top<region.y+region.height;
  }
  const protectedText='script,style,noscript,canvas,input,textarea,select'+(options.extract?'':',[contenteditable]');
  const collapsed = new Set();
  function* walk(root,mask,omit) {
    const skip = mask === NodeFilter.SHOW_TEXT ? excluded + ',' +
      (options.extract?'script,style,noscript,canvas':protectedText) : excluded;
    const filter = node => node.nodeType === Node.ELEMENT_NODE && (node === omit || collapsed.has(node) || node.matches(skip))
      ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    const walker = root => document.createTreeWalker(root, mask | NodeFilter.SHOW_ELEMENT, filter);
    const stack=[walker(root)];
    while(stack.length) {
      const current = stack.at(-1);
      const node=current.nextNode();
      if(!node) {stack.pop();continue;}
      // Plain native choices are read through select.options. Rich choices
      // can contain independent controls or shadow hosts and need the full walk.
      if (mask === NodeFilter.SHOW_ELEMENT && node instanceof HTMLSelectElement &&
          !node.querySelector(':not(option,optgroup),[role],[contenteditable]')) {
        let last = node;
        while (last.lastChild) last = last.lastChild;
        current.currentNode = last;
      }
      if(node.shadowRoot) stack.push(walker(node.shadowRoot));
      yield node;
    }
  }
  function textWindow(root,limit,offset=0,scoped=false,omit) {
    let content='',position=0;
    if (root.nodeType === Node.ELEMENT_NODE && composedMatch(root, protectedText)) return {text:'',more:false};
    for(const node of walk(root,NodeFilter.SHOW_TEXT,omit)) {
      const field=options.extract && node.nodeType===Node.ELEMENT_NODE &&
        node.matches('input,textarea,select');
      if(!field && node.nodeType!==Node.TEXT_NODE) continue;
      const el=field?node:node.parentElement || node.getRootNode().host;
      if(field) {
        if(!visible(el) || el.matches('input:is([type=password i],[type=file i],[type=hidden i]),[autocomplete*=password i],[autocomplete*=one-time-code i]')) continue;
      } else if(!el || !visible(el) || composedMatch(el,protectedText) ||
          (scoped && (!intersects(el) || (options.area && areaFor(el)!==options.area)))) continue;
      const value=!field ? node.textContent.trim() : el.localName==='select' ?
        Array.from(el.selectedOptions,o=>o.label).join(', ') :
        el.matches('[type=checkbox i],[type=radio i]') ? String(el.checked) : el.value;
      if(!value) continue;
      const piece=(position?' ':'')+value;
      const start=Math.max(0,offset-position);
      position+=piece.length;
      if(start<piece.length) content+=piece.slice(start,start+limit+1-content.length);
      if(content.length>limit) break;
    }
    return {text:content.slice(0,limit),more:content.length>limit};
  }
  const visibleText=(root,limit)=>textWindow(root,limit).text;
  // Native top-layer dialogs follow paint order, which can differ from DOM order.
  const modalSelector='dialog:modal,[role="dialog"],[role="alertdialog"]';
  const dialogs=[...document.querySelectorAll(modalSelector)];
  for(let focused=document.activeElement;focused?.shadowRoot?.activeElement;) {
    const root=focused.shadowRoot;
    dialogs.push(...root.querySelectorAll(modalSelector));
    focused=root.activeElement;
  }
  const painted=dialogs.filter(el=>{
    if (!el.checkVisibility({visibilityProperty:true,opacityProperty:true}) || !el.getClientRects().length) return false;
    if (el.matches('dialog:modal')) return true;
    // Empty ARIA portal mounts can retain a zero-area client rect after close.
    // A zero-height wrapper can still paint an overflowing dialog, though.
    const rect=el.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      // Whitespace, hidden descendants and clipped positioned children
      // do not block the document. Keep an overflowing live portal only
      // when a descendant actually receives a hit inside the viewport.
      let live=false;
      for (const child of walk(el,NodeFilter.SHOW_ELEMENT)) {
        const r=child.getBoundingClientRect();
        const left=Math.max(0,r.left), right=Math.min(innerWidth,r.right);
        const top=Math.max(0,r.top), bottom=Math.min(innerHeight,r.bottom);
        if (right<=left || bottom<=top || !visible(child)) continue;
        const hit=child.getRootNode().elementFromPoint((left+right)/2,(top+bottom)/2);
        if (hit && (hit===child || child.contains(hit))) {live=true;break;}
      }
      if (!live) {collapsed.add(el);return false;}
    }
    if (el.matches('[aria-modal="true"]')) return true;
    // A floating chat panel may leave the rest of the page usable. Infer a
    // modal only with evidence of a viewport-covering, pointer-blocking host.
    if (el.matches('[aria-modal="false"]') || !visible(el)) return false;
    const covers=node=>{
      const r=node.getBoundingClientRect();
      return r.left<=0 && r.top<=0 && r.right>=innerWidth && r.bottom>=innerHeight &&
        getComputedStyle(node).pointerEvents!=='none';
    };
    for (let p=el;p;p=p.parentElement || p.getRootNode().host) {
      if(getComputedStyle(p).position!=='fixed') continue;
      if(covers(p)) return true;
      const backdrop=p.previousElementSibling;
      if(backdrop && getComputedStyle(backdrop).position==='fixed' && covers(backdrop) &&
          visible(backdrop) && [[1,1],[innerWidth-1,innerHeight-1]].some(([x,y])=>
            backdrop===p.getRootNode().elementFromPoint(x,y))) return true;
    }
    return false;
  });
  const receivesHit=el=>{
    const r=el.getBoundingClientRect();
    const hit=el.getRootNode().elementFromPoint((Math.max(0,r.left)+Math.min(innerWidth,r.right))/2,
      (Math.max(0,r.top)+Math.min(innerHeight,r.bottom))/2);
    return hit && (el===hit || el.contains(hit));
  };
  let front=painted.findLast(receivesHit) ?? painted.at(-1);
  // A portaled picker can take focus from its combobox after the first
  // selection. Keep the same explicit relation while focus is on either side.
  if (front && visible(front)) {
    const root=front.getRootNode(), focus=root.activeElement;
    const selector='[role="combobox"][aria-expanded="true"][aria-haspopup="dialog"][aria-controls]';
    let owners=[];
    if (front.contains(focus)) {
      if (focus.matches(selector)) owners=[focus];
    } else if (focus?.closest('[role="dialog"]')) {
      owners=front.querySelectorAll(selector);
    }
    for (const owner of owners) {
      const popup=root.getElementById(owner.getAttribute('aria-controls'));
      if (!popup?.matches('[role="dialog"]') || popup.contains(front) ||
          (owner!==focus && !popup.contains(focus)) || !visible(owner) || disabled(owner) ||
          !visible(popup) || collapsed.has(popup) || !receivesHit(popup)) continue;
      front=popup;
      break;
    }
  }
  const target = options.foregroundTarget ?? options.frameOwner;
  if (target) {
    if (options.frameOwner) {
      if (!visible(target)) return false;
      const sandbox = target.getAttribute('sandbox');
      if (sandbox !== null && !sandbox.split(/\s+/).includes('allow-same-origin')) return false;
    }
    if(!front) return true;
    for(let node=target;node;node=node.assignedSlot || node.parentElement || node.getRootNode().host)
      if(node===front) return true;
    return false;
  }
  let foreground;
  if(front && visible(front)) {
    const label=(front.getAttribute('aria-labelledby') || '').split(/\s+/)
      .map(id=>front.getRootNode().getElementById(id)).filter(el=>el && visible(el))
      .map(el=>visibleText(el,160)).join(' ');
    const {x,y,width,height}=front.getBoundingClientRect();
    foreground={role:front.getAttribute('role') || 'dialog',name:(label || front.getAttribute('aria-label') || '').slice(0,160),
      bounds:{x,y,width,height}};
  }
  if (options.extract) {
    const {mode,index=0,limit=100,scope='active',row=0,column=0,offset=0}=options.extract;
    const root=scope==='active' && front ? front : document;
    const omit=scope==='background' ? front : undefined;
    const selector={table:'table',list:'ul,ol',article:'article,main',form:'form,[role=form]'}[mode];
    const readable=el=>visible(el) && !composedMatch(el,protectedText) && !omit?.contains(el);
    let source,ordinal=0;
    for(const candidate of root.querySelectorAll(selector)) {
      if(readable(candidate) && ordinal++===index) { source=candidate; break; }
    }
    const rows=[];
    const layer=front?'dialog':'page';
    const result=next=>({summary:{mode,found:Boolean(source),rows,truncated:!!next,layer,...(next && {next})}});
    if(!source) return result();
    const items=mode==='table'?source.rows:mode==='list'?source.children:[source];
    let remaining=24000, position=0, cellsLeft=4000;
    for(const item of items) {
      if(!readable(item) || (mode==='list' && item.localName!=='li')) continue;
      const r=position++;
      if(r<row) continue;
      if(rows.length>=limit || !remaining || !cellsLeft) return result({row:r});
      const cells=mode==='table'?Array.from(item.cells).filter(readable):[item];
      const values=[];
      rows.push(values);
      for(let c=r===row?column:0;c<cells.length;c++) {
        if(!remaining || !cellsLeft) return result({row:r,column:c});
        const start=r===row && c===column?offset:0;
        const padding=options.padding || 0, skip=Math.min(start,padding);
        const value=textWindow(cells[c],remaining+skip+padding,start-skip,false,omit);
        const length=Math.min(remaining,Math.max(0,value.text.length-skip));
        values.push({padded:value.text,skip,length});
        remaining-=length;
        cellsLeft--;
        if(value.more || value.text.length>skip+length) return result({row:r,column:c,offset:start+length});
      }
    }
    return result();
  }
  if (options.canvas) {
    const root = front || document;
    let truncated = false;
    const rows = (selector, describe) => {
      const result = [];
      for (const el of root.querySelectorAll(selector)) {
        if (!visible(el) || composedMatch(el, 'input,textarea,select,[contenteditable]')) continue;
        if (result.length >= 100) { truncated = true; break; }
        result.push(describe(el));
      }
      return result;
    };
    const label = el => visibleText(el, 512) || (el.getAttribute('aria-label') || '').slice(0, 512);
    const surfaces = rows('canvas', el => {
      const {x,y,width,height} = el.getBoundingClientRect();
      return {label:(el.getAttribute('aria-label') || el.title || '').slice(0,160), bounds:{x,y,width,height}};
    });
    const nodeRows = rows('.react-flow__node', el => ({
      id:(el.getAttribute('data-id') || '').slice(0,128), label:label(el), selected:el.classList.contains('selected')
    }));
    const edges = rows('.react-flow__edge', el => {
      const accessibleLabel = (el.getAttribute('aria-label') || '').slice(0,512);
      const endpoints = /^Edge from (\S+) to (\S+)$/.exec(accessibleLabel);
      return {id:(el.getAttribute('data-id') || '').slice(0,128), label:accessibleLabel || label(el),
        selected:el.classList.contains('selected'), ...(endpoints && {source:endpoints[1],target:endpoints[2]})};
    });
    const messages = rows('[data-message-author-role], [role="log"] > [role="article"]', el => ({
      role:['user','assistant','system','tool'].includes(el.dataset.messageAuthorRole) ? el.dataset.messageAuthorRole : 'message',
      text:label(el)
    }));
    const attachments = rows('a[download]', el => ({label:label(el)}));
    const adapter = root.querySelector('.react-flow') ? 'react-flow' : messages.length ? 'chat' : 'unsupported';
    const reason = adapter === 'unsupported' && (surfaces.length
      ? 'canvas_without_semantic_adapter' : 'no_supported_markup');
    return {adapter, ...(reason && {reason}), ...(surfaces.length && {surfaces}),
      nodes:nodeRows, edges, messages, attachments, truncated};
  }
  const nodes=[],details=[];
  function stateOf(el) {
    const state = {};
    if (!el.hasAttributes()) return state;
    for (const key of ['checked', 'pressed', 'expanded', 'selected']) {
      const raw = el.getAttribute('aria-' + key);
      if (raw === 'true' || raw === 'false') state[key] = raw === 'true';
      else if (raw === 'mixed' && (key === 'checked' || key === 'pressed')) state[key] = raw;
    }
    if (el.matches('input[type="checkbox"],input[type="radio"]'))
      state.checked = el.indeterminate && el.type === 'checkbox' ? 'mixed' : el.checked;
    for (const [attribute, key] of [
      ['aria-valuenow', 'valueNow'], ['aria-valuemin', 'valueMin'], ['aria-valuemax', 'valueMax'],
      ['aria-level', 'level'], ['aria-posinset', 'positionInSet'], ['aria-setsize', 'setSize'],
    ]) {
      const raw = el.getAttribute(attribute);
      if (raw === null || raw.trim() === '') continue;
      const value = Number(raw);
      if (Number.isFinite(value)) state[key] = value;
    }
    if (state.checked === undefined && el.matches(radioLike)) {
      const value = el.getAttribute('data-state');
      if (value === 'checked' || value === 'unchecked') state.checked = value === 'checked';
      else if (/(?:^|[-_ ])checked(?:$| )/i.test(el.className)) state.checked = true;
    }
    const orientation = el.getAttribute('aria-orientation');
    if (orientation === 'horizontal' || orientation === 'vertical') state.orientation = orientation;
    return state;
  }
  const locator=options.locator;
  // Native and ARIA controls follow the normal path. For unlabelled
  // widgets require both a control signal and a compatible container.
  const radioLike = ':is(span,div):is([value],[data-value],[aria-checked]):not([role],[contenteditable])';
  const dateLike = 'td:is([title],[data-date]):not([role],[contenteditable])';
  const monthHints = new WeakMap();
  function calendarDate(el) {
    const date = el.getAttribute('data-date') ?? el.title;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    const time = Date.parse(date);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0,10) !== date) return;
    const table = el.closest('table');
    if (!table || !(table.closest('[class*="calendar" i],[class*="picker" i]') ||
        (el.hasAttribute('data-date') && table.matches('[role="grid"]')))) return;
    const day = visibleText(el,8).trim();
    if (!/^\d{1,2}$/.test(day) || Number(day) !== Number(date.slice(-2))) return;
    if (el.matches('[data-outside]:not([data-outside="false"]),[data-outside-month="true"]')) return;
    // Some calendars mark only the current month's cells. Cache per table.
    const current = 'td[class*="cell-in-view"],td[data-in-month="true"]';
    if (!monthHints.has(table)) monthHints.set(table,!!table.querySelector(current));
    if (monthHints.get(table) && !el.matches(current)) return;
    return date;
  }
  const selector=radioLike+','+dateLike+',[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="option"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="slider"],[role="spinbutton"],[role="treeitem"],[role="gridcell"],[role="searchbox"],[role="combobox"],[role="listbox"],a[href],a:not([role]),button,input,textarea,select,label,[role="button"],[role="link"],[contenteditable="true"]' +
    (locator ? ',h1,h2,h3,h4,h5,h6,[role="heading"]' : '');
  const offset=options.elementOffset===undefined?0:options.elementOffset;
  const limit=options.limit??180;
  let seen=0,moreControls=false,hasCanvas=false;
  const candidates=[];
  let matchCount=0;
  // Chromium can traverse the tree to resolve labels for each control.
  // Check once per observation in light DOM. Shadow roots use native association.
  let documentHasLabels;
  function labelName(el) {
    if (el.getRootNode() === document && !(documentHasLabels ??= !!document.querySelector('label'))) return '';
    return Array.from(el.labels || []).filter(visible).map(label => visibleText(label, 160)).join(' ');
  }
  // Group controls by accessible landmarks. Never expose a CSS selector or
  // infer an action from the label. Identically named regions share a group.
  const areaCache=new WeakMap(), areas=new Map();
  const landmarks='main,nav,aside,form,section,article,fieldset,header,footer,[role="region"],[role="main"],[role="navigation"],[role="toolbar"],[role="form"]';
  function areaFor(el) {
    for(let p=el;p && p!==front;p=p.assignedSlot || p.parentElement || p.getRootNode().host) {
      if (!p.matches(landmarks)) continue;
      if (!areaCache.has(p)) {
        const label=(p.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)
          .map(id=>p.getRootNode().getElementById(id)).filter(node=>node && visible(node))
          .map(node=>visibleText(node,100)).join(' ');
        const heading=p.querySelector(':scope > :is(h1,h2,h3,legend,[role="heading"])');
        const name=(label || p.getAttribute('aria-label') || (heading && visible(heading) && visibleText(heading,100)) || '').trim();
        areaCache.set(p,name.slice(0,100));
      }
      if (areaCache.get(p)) return areaCache.get(p);
    }
    return '';
  }
  // Rank a bounded prefix consistently on every cursor page. Keep overflow
  // in document order, so each control remains reachable exactly once.
  // Once ranking keeps document order, later cursors can stream controls
  // directly. Persist only this bit in the existing page-bound cursor.
  let linear=options.linear===true;
  const rank=options.brief && !linear && !locator && !options.name && !region && offset!==null && offset<512;
  const prefix=[], patterns=new Map();
  function flushPrefix() {
    if(!prefix.length) return;
    if(prefix.length>limit) {
      for(const row of prefix) {
        const repeated=patterns.get(row.pattern)>1;
        row.score=(row.el.form && row.el.type==='submit' ? 4 : 0) + (repeated ? 0 : 2) +
          (row.role==='button' || row.role==='textbox' ? 1 : 0);
      }
      prefix.sort((a,b)=>b.score-a.score);
      // Show one representative per named group before repeating a group.
      const represented=new Set();
      for(const row of prefix) {
        row.first=!!row.area && !represented.has(row.area);
        if(row.area) represented.add(row.area);
      }
      prefix.sort((a,b)=>Number(b.first)-Number(a.first));
    }
    linear=prefix.every((row,i)=>row.index===i);
    for(const row of prefix) {
      collect(row.el,row.role,row.name,row.control,row.area);
      if(moreControls) break;
    }
    prefix.length=0;
  }
  function semanticScope(el, wanted) {
    for(let parent=el.parentElement || el.getRootNode().host; parent;
        parent=parent.assignedSlot || parent.parentElement || parent.getRootNode().host) {
      const role=parent.getAttribute('role') || {section:'region',tr:'row',fieldset:'group',form:'form',dialog:'dialog'}[parent.localName];
      if(!['region','row','group','form','dialog','listitem','article'].includes(role)) continue;
      const labelled=(parent.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)
        .map(id=>parent.getRootNode().getElementById(id)).filter(node=>node && visible(node))
        .map(node=>visibleText(node,160)).join(' ');
      const name=(labelled || parent.getAttribute('aria-label') || visibleText(parent,160)).slice(0,160);
      if(!wanted || (role===wanted.role && name===wanted.name)) return {role,name};
    }
  }
  function geometry(el) {
    const {x,y,width,height}=el.getBoundingClientRect();
    const cx=x+width/2,cy=y+height/2;
    const target=el.getRootNode().elementFromPoint(cx,cy);
    const hit=!!target && (target===el || el.contains(target));
    let scrollable=false;
    for(let p=el.parentElement;p;p=p.parentElement || p.getRootNode().host) {
      const style=getComputedStyle(p);
      if ((p.scrollHeight>p.clientHeight && /auto|scroll/.test(style.overflowY)) ||
          (p.scrollWidth>p.clientWidth && /auto|scroll/.test(style.overflowX))) {
        scrollable=true;
        break;
      }
    }
    const inViewport=cx>=0 && cy>=0 && cx<innerWidth && cy<innerHeight;
    return {bounds:{x,y,width,height},hit,inViewport,scrollable};
  }
  function add(el,role,name,control=el) {
    const area=(rank || options.area) ? areaFor(el) : '';
    if(options.area && area!==options.area) return;
    if(rank && !prefixDone) {
      scanned++;
      const pattern=role+'\n'+name.replace(/\d+/g,'#');
      patterns.set(pattern,(patterns.get(pattern) || 0)+1);
      if(area) areas.set(area,(areas.get(area) || 0)+1);
      prefix.push({el,role,name,control,area,pattern,index:prefix.length});
      if(prefix.length===512) {prefixDone=true;flushPrefix();}
      return;
    }
    collect(el,role,name,control,area);
  }
  let prefixDone=false,scanned=0;
  function collect(el,role,name,control,area) {
    if(locator) {
      // Resolve cheap mismatches before asking Chromium for layout. Still
      // check every matching candidate so hidden duplicates stay excluded.
      if(role!==locator.role || name!==locator.name || !visibleControl(el) || disabled(el) || !intersects(el)) return;
      const within=semanticScope(el,locator.within);
      if(locator.within && !within) return;
      matchCount++;
      if(candidates.length<8) candidates.push({role,name,...(within && {within})});
      if(matchCount===2) {nodes.length=0;details.length=0;}
      if(matchCount!==1) return;
    } else {
      if(options.name && !name.toLowerCase().includes(options.name.toLowerCase())) return;
      if(seen++<offset) return;
      if(nodes.length===limit) {moreControls=true;return;}
    }
    if(linear && !area) area=areaFor(el);
    // Read state and option lists only for controls entering the result.
    let choices;
    if (role === 'combobox' && el.options && (!options.brief || options.expand?.includes('options'))) {
      choices = [];
      for (const option of el.options) {
        if (composedMatch(option, excluded) || option.querySelector(excluded)) continue;
        choices.push({label:option.label.slice(0,160), value:option.value.slice(0,256)});
        if (choices.length === 64) break;
      }
    }
    nodes.push(el);
    details.push({role,name,...(area && !options.area && {area}),...stateOf(control),...(options.expand?.includes('geometry') && {geometry:geometry(el)}),...(choices && {options:choices})});
  }
  for(const el of textOnly || offset===null ? [] : walk(front || document,NodeFilter.SHOW_ELEMENT)) {
    if(moreControls) break;
    if (el.localName === 'canvas' && !locator && !options.name && visible(el) && intersects(el)) hasCanvas = true;
    if(!el.matches(selector) || el.matches('input[type="hidden"]')) continue;
    if(!locator && (!visibleControl(el) || disabled(el) || !intersects(el))) continue;
    // Some component libraries paint controls without ARIA or native inputs.
    // Only infer leaf controls in a recognizable group or date picker.
    if (el.matches(radioLike) || el.matches(dateLike)) {
      if (disabled(el) || composedMatch(el,excluded) || el.isContentEditable ||
          el.matches('[disabled],[data-disabled]:not([data-disabled="false"])') ||
          el.querySelector('input,button,a[href],select,textarea,[role],[contenteditable]') ||
          /(?:^|[-_ ])disabled(?:$| )/i.test(el.className) || getComputedStyle(el).cursor !== 'pointer') continue;
      if (el.matches(radioLike)) {
        const group = el.parentElement;
        if (!group || !(group.matches('[role="radiogroup"]') ||
            (/(?:^|[-_ ])radio[-_]?group(?:$|[-_ ])/i.test(group.className) &&
             /(?:^|[-_ ])radio(?:$|[-_ ])/i.test(el.className)))) continue;
        const name = visibleText(el,160).trim();
        if (name) add(el,'radio',name);
      } else {
        const date = calendarDate(el);
        if (date) add(el,'gridcell',date);
      }
      continue;
    }
    if (el instanceof HTMLLabelElement && !el.matches('[role="button"],[role="link"],[contenteditable="true"]')) {
      // Chromium dispatches the native activation through the visible label.
      // Keep the ref on the control when the control already has a target.
      const control = el.control;
      if (!control || composedMatch(control,excluded) || disabled(control) || visible(control) ||
          !control.matches('input[type="checkbox"],input[type="radio"]')) continue;
      const name = visibleText(el, 160);
      if (name) add(el,'label',name,control);
      continue;
    }
    const type = el.type || '';
    const explicitRole = el.getAttribute('role');
    let role;
    // Match Chromium's accessibility role for checkable buttons and inputs.
    if (['switch','checkbox','radio'].includes(explicitRole)) role = explicitRole;
    else if (el.matches('a[href],[role="link"]')) role = 'link';
    else if (el.matches('a:not([role])')) {
      // Script actions often use a short anchor inside a much wider grid cell.
      // Keep the click on the anchor itself, never infer a navigation URL.
      // A decorative anchor can inherit the pointer from an enclosing
      // action. Leave that action (including its disabled state) in charge.
      const action='button,input,select,textarea,a[href],[role="button"],[role="link"]';
      if (el.isContentEditable || getComputedStyle(el).cursor !== 'pointer' ||
          getComputedStyle(el).pointerEvents === 'none' || el.querySelector(action) ||
          composedMatch(el,action+',[disabled],[data-disabled]:not([data-disabled="false"])')) continue;
      role = 'button';
    }
    else if (el.matches('button,[role="button"],input[type="submit"],input[type="button"]')) role = 'button';
    else if (el.matches('select')) role = 'combobox';
    else if (el.matches('h1,h2,h3,h4,h5,h6,[role="heading"]')) role = 'heading';
    else if (['checkbox', 'radio'].includes(type)) role = type;
    else role = explicitRole || 'textbox';
    if (locator && role !== locator.role) continue;
    let referenced = '';
    for (const id of (el.getAttribute('aria-labelledby') || '').match(/\S+/g) || []) {
      const label = el.getRootNode().getElementById(id);
      if (!label || !visible(label)) continue;
      const part = visibleText(label, 160 - referenced.length);
      if (part) referenced += (referenced ? ' ' : '') + part;
      if (referenced.length >= 160) break;
    }
    const name = referenced || el.getAttribute('aria-label') ||
      labelName(el) ||
      (el.firstChild?.nodeType===Node.TEXT_NODE && !el.firstChild.nextSibling && !el.shadowRoot
        ? (!composedMatch(el,protectedText) && el.firstChild.data.trim().slice(0,160))
        : visibleText(el,160)) || (el.matches('input[type="submit"],input[type="button"]') && el.value) ||
      el.getAttribute('placeholder') || el.getAttribute('name') ||
      (role==='button' && !composedMatch(el,excluded) && el.getAttribute('title')) || role;
    add(el,role,name.trim().slice(0,160));
  }
  flushPrefix();
  const textOffset=options.textOffset===undefined?0:options.textOffset;
  const textLimit=options.textLimit??8000,padding=options.padding??0;
  const start=Math.max(0,(textOffset??0)-padding);
  const skip=(textOffset??0)-start;
  // Keep a bounded comparison window for late results without sending the
  // whole document to the model. Only the initial brief page needs it.
  const compare=options.brief && textOffset===0 && !textOnly;
  const window=locator || options.name || textOffset===null ? {text:'',more:false} :
    textWindow(front || document.body || document.documentElement,(compare?8000:textLimit)+skip+padding,start,true);
  const text=window.text.slice(skip,skip+textLimit);
  const more=window.more || window.text.length>skip+textLimit;
  const textWindowInfo=padding ? {padded:window.text,skip,length:text.length} : undefined;
  if (options.origins && textOnly) return {origin:self.origin,text,textWindowInfo};
  if (textOnly) return text;
  const next=moreControls || more ? {elementOffset:moreControls?offset+nodes.length:null,textOffset:more?textOffset+text.length:null} : null;
  if(next && linear && moreControls) next.linear=true;
  if (options.expectedNode) return nodes.length===1 && nodes[0]===options.expectedNode;
  const match=locator ? {status:matchCount===1?'unique':matchCount?'ambiguous':'missing',count:matchCount,candidates} : undefined;
  const summary={text,details,next,...(hasCanvas && {hasCanvas}),origin:self.origin,textWindowInfo,foreground,...(match && {match})};
  if(compare && more) summary.comparison={padded:window.text,more:window.more};
  summary.overview={visibility:document.visibilityState,title:document.title.slice(0,160+padding),viewport:{width:innerWidth,height:innerHeight},
    layer:foreground?'dialog':'page',expand:foreground?['background','geometry']:['geometry']};
  if (options.brief) {
    const root=front || document;
    if (rank && !offset && !options.area) {
      const groups=[...areas].map(([name,controls])=>({name,controls}));
      if(groups.length) summary.overview.areas=groups.slice(0,8);
      summary.overview.controls=scanned;
      if(prefixDone || groups.length>8) summary.overview.partial=true;
    }
    const alerts=[];
    for(const el of root.querySelectorAll('[role="alert"],[role="status"],[aria-live="assertive"],[aria-live="polite"]')) {
      if(!visible(el) || composedMatch(el,protectedText)) continue;
      const message=visibleText(el,160+padding);
      if(message && !alerts.includes(message)) alerts.push(message);
      if(alerts.length===3) break;
    }
    if(alerts.length) summary.overview.alerts=alerts;
    const headings=[];
    for(const h of root.querySelectorAll('h1,h2,h3,[role="heading"]')) {
      if(!visible(h) || composedMatch(h,protectedText)) continue;
      const label=visibleText(h,100+padding);
      if(label) headings.push(label);
      if(headings.length===5) break;
    }
    if(headings.length) summary.overview.headings=headings;
    if (nodes.some(el=>el.matches('select'))) summary.overview.expand.push('options');
    summary.overview.hasFrames=Array.from(root.querySelectorAll('iframe,frame')).some(visible);
    if (foreground) {
      const {x,y,width,height}=foreground.bounds;
      summary.overview.dialogOverflow=x<0 || y<0 || x+width>innerWidth || y+height>innerHeight;
    }
  }
  if(foreground && options.expand?.includes('background')) {
    const bg=textWindow(document.body || document.documentElement,1200+padding,0,false,front);
    summary.background={text:bg.text,more:bg.more || bg.text.length>1200};
  }
  if (options.summaryOnly) return summary;
  if (options.reuseIfSame) return nodes.length === options.previousNodes.length &&
    nodes.every((node, i) => node === options.previousNodes[i]) ? summary : null;
  if (!options.previousNodes) return {nodes,summary};
  // Match the DOM objects themselves. Reordering or duplicate labels cannot
  // redirect an old ref to a replacement element.
  const previous = new Map(options.previousNodes.map((node, index) => [node, index]));
  const freshNodes = {};
  const previousIndices = nodes.map((node, index) => {
    if (previous.has(node)) return previous.get(node);
    freshNodes[index] = node;
    return -1;
  });
  return { nodes, freshNodes, summary:{...summary,previousIndices} };
}

// This path is reserved for read-only observers. Actionable owners use the
// native CDP reference registry maintained by the service.
export async function readDocumentSummary(tab, origins, options = {}) {
  if (!tab.summarySession) tab.summarySession = await tab.page.context().newCDPSession(tab.page);
  const session = tab.summarySession;
  const allowed = JSON.stringify(origins);
  const expression = `(${allowed}.includes(self.origin) && ${allowed}.includes(location.origin)) ? (${inspectDocument})(${JSON.stringify(options)}).summary : null`;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!tab.summaryContext || tab.summaryContext.documentId !== tab.documentId) {
      const documentId = tab.documentId;
      const {frameTree} = await session.send('Page.getFrameTree');
      const {executionContextId} = await session.send('Page.createIsolatedWorld', {
        frameId: frameTree.frame.id, worldName: 'open-browser-observer',
      });
      tab.summaryContext = { documentId, executionContextId };
    }
    let response;
    try {
      response = await session.send('Runtime.evaluate', {
        contextId: tab.summaryContext.executionContextId, expression, returnByValue: true,
      });
    } catch (error) {
      // A renderer may invalidate the world before its navigation event reaches the service.
      if (attempt || !/context/i.test(error.message)) throw error;
      tab.summaryContext = undefined;
      continue;
    }
    if (response.exceptionDetails) throw new Error('observation_failed');
    if (!response.result.value) throw Object.assign(new Error('origin_denied'), {code:'origin_denied'});
    return response.result.value;
  }
}

export const observationStateKeys = Object.freeze(['checked', 'pressed', 'expanded', 'selected', 'valueNow', 'valueMin', 'valueMax',
  'level', 'positionInSet', 'setSize', 'orientation']);

// Internal only. A spread of the observation keeps the symbol while JSON
// (including MCP responses and persisted receipts) cannot serialize it.
export const comparisonText=Symbol('comparisonText');

export function observationDelta(before, after) {
  // Match duplicate role/name pairs with a multiset. The previous splice plus
  // findIndex implementation was quadratic for large pages and made delta
  // generation dominate otherwise small post-action receipts.
  const matches = new Map();
  const matched = new Set();
  for (const [index, {role, name}] of before.elements.entries()) {
    const byName = matches.get(role) || new Map();
    const entry = byName.get(name) || {indices: [], next: 0};
    entry.indices.push(index);
    byName.set(name, entry);
    matches.set(role, byName);
  }
  const added = [];
  for (const {role, name} of after.elements) {
    const entry = matches.get(role)?.get(name);
    if (!entry || entry.next >= entry.indices.length) added.push({role, name});
    else matched.add(entry.indices[entry.next++]);
  }
  const removed = [];
  for (const [index, {role, name}] of before.elements.entries()) {
    // The matched indices are consumed in first-occurrence order. Marking
    // them with a set keeps the final removal pass linear and preserves the
    // old splice/findIndex ordering for duplicate labels.
    if (!matched.has(index)) removed.push({role, name});
  }
  const prior=before[comparisonText]?.text ?? before.text;
  const current=after[comparisonText]?.text ?? after.text;
  const textChanged=prior!==current;
  let text=after.text;
  if(textChanged && after[comparisonText]) {
    let first=0;
    while(first<current.length && current[first]===prior[first]) first++;
    const start=Math.max(0,first-120);
    text=current.slice(start,start+480);
  }
  const oldByRef = new Map(before.elements.map(item => [item.ref, item]));
  const changed = after.elements.filter(item => {
    const old = oldByRef.get(item.ref);
    return old && observationStateKeys.some(key => item[key] !== old[key]);
  });
  const alerts=after.overview?.alerts ?? [];
  const layer=after.overview?.layer;
  return {
    ...(JSON.stringify(before.overview?.alerts ?? [])!==JSON.stringify(alerts) && {alerts}),
    ...(layer && before.overview?.layer && layer!==before.overview.layer && {layer}),
    ...(changed.length && {changed}), textChanged, ...(textChanged && {text}), ...((before[comparisonText]?.more || after[comparisonText]?.more) && {textPartial:true}), added, removed };
}
