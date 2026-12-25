/** What a mod's source does, in terms that survive a port: IDs, events, saved fields, payloads, responsibilities. */
import { callsIn, names, textValue, typeOf, unquote, type Call, type Range, type Source, type SourceMethod } from './java-source.ts';

export type Place = { path: string; line: number; excerpt: string };
export type Listener = { event: string; pre: 'pre' | 'post' | null; method: string; bus: 'mod' | 'game' | null; side: 'client' | 'server' | 'both'; priority: string; cancelled: boolean; place: Place };
export type Field = { key: string; reads: Place[]; writes: Place[]; removes: Place[]; domain: 'item' | 'entity' | 'world' | 'other' };
export type Component = { id: string; name: string; persistent: boolean; synced: boolean; reads: Place[]; writes: Place[]; removes: Place[]; defaults: boolean; place: Place };
export type Handler = { place: Place; scheduled: boolean; checks: string[]; touchesGame: boolean; replies: string[]; sender: boolean; changes: boolean };
export type Payload = { key: string; name: string; id: string | null; direction: 'server' | 'client' | null; encode: string[] | null; decode: string[] | null; loose: boolean; mainThread: boolean; handler: Handler | null; place: Place };
export type ScreenAction = { screen: string; action: string; payload: string; place: Place };
export type Facts = {
  registered: Map<string, Place[]>; computedIds: number; registers: { name: string; place: Place; attached: boolean }[];
  listeners: Listener[]; fields: Map<string, Field>; components: Map<string, Component>; codecFields: Map<string, Place>; customDataReads: Set<string>;
  payloads: Map<string, Payload>; actions: ScreenAction[]; responsibilities: Map<string, Place[]>; providers: Map<string, Place>; computedKeys: number;
};

const squeeze = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
/** One payload by its full name, and the part two editions usually share when their suffixes differ. */
export const payloadKey = (name: string) => squeeze(name.split('.').at(-1)!);
export const payloadStem = (name: string) => squeeze(name.split('.').at(-1)!.replace(/(?:C2S|S2C|Serverbound|Clientbound|CP|SP)/g, '').replace(/(?:Packet|Payload|Message|Msg)$/, '').replace(/^(?:Packet|Payload|Message|Msg)(?=[A-Z])/, '')) || squeeze(name);
const registryWords: Record<string, string> = { menutype: 'menu', menu: 'menu', entitytype: 'entity', blockentitytype: 'block_entity', mobeffect: 'mob_effect', soundevent: 'sound_event', creativemodetab: 'creative_tab', recipeserializer: 'recipe_serializer', recipetype: 'recipe_type', particletype: 'particle', armormaterial: 'armor_material', attachmenttype: 'attachment', datacomponenttype: 'component', globallootmodifierserializer: 'loot_modifier', lootmodifierserializer: 'loot_modifier' };
const registryOf = (text: string) => { const word = squeeze(text).replace(/ies$/, 'y').replace(/(?<=[a-z])s$/, ''); return registryWords[word] || (text.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().replace(/ies$/, 'y').replace(/s$/, '')); };
const nbtType = /^(?:CompoundTag|NBTTagCompound|CompoundNBT)$/, nbtRead = /^(?:get|has|contains)(?:Int|Long|Short|Byte|Float|Double|Boolean|String|UUID|Compound|List|IntArray|LongArray|ByteArray|AllKeys)?$/, nbtWrite = /^put(?:Int|Long|Short|Byte|Float|Double|Boolean|String|UUID|IntArray|LongArray|ByteArray)?$/;
const permissions = /^(?:hasPermission|hasPermissions|stillValid|distanceToSqr|distanceTo|canInteractWith|canInteractWithBlock|canInteractWithEntity|closerThan|mayInteract|mayBuild|isOwner|isOwnedBy|isSpectator|isCreative|isHolding)$|(?:canUse|isAllowed|checkPermission|validate|verify|isWithinRange|inRange)/;
const wire: Record<string, string> = { varint: 'varint', int: 'int', long: 'long', varlong: 'varlong', short: 'short', unsignedshort: 'short', byte: 'byte', unsignedbyte: 'byte', float: 'float', double: 'double', boolean: 'boolean', bool: 'boolean', utf: 'string', stringutf8: 'string', uuid: 'uuid', blockpos: 'block_pos', nbt: 'nbt', compoundtag: 'nbt', trustedcompoundtag: 'nbt', item: 'item', itemstack: 'item', optionalstreamcodec: 'item', resourcelocation: 'id', component: 'text', trustedstreamcodec: 'text', enum: 'enum', collection: 'list', list: 'list', map: 'map', optional: 'optional', nullable: 'optional', bytearray: 'bytes', varintarray: 'varints' };
const wireOf = (name: string) => wire[squeeze(name)] || squeeze(name);
const eventName = (type: string) => type.replace(/<.*$/, '').split('.').slice(-3).filter(part => /^[A-Z]/.test(part)).join('.');

export function collectFacts(source: Source): Facts {
  const out: Facts = { registered: new Map(), computedIds: 0, registers: [], listeners: [], fields: new Map(), components: new Map(), codecFields: new Map(), customDataReads: new Set(), payloads: new Map(), actions: [], responsibilities: new Map(), providers: new Map(), computedKeys: 0 };
  const pendingComponents: { name: string; kind: string; place: Place }[] = [], sends: { method: SourceMethod; call: Call }[] = [], handlerMethods = new WeakMap<Handler, SourceMethod>();
  const placeOf = (method: { file: { path: string } }, line: number, excerpt: string): Place => ({ path: method.file.path, line, excerpt: excerpt.slice(0, 160) });
  const duty = (name: string, place: Place) => { const list = out.responsibilities.get(name); if (list) { if (list.length < 4) list.push(place); } else out.responsibilities.set(name, [place]); };
  // ── Registers: the field that holds a DeferredRegister, and helpers that pass an ID on to one ──
  const registers = new Map<string, { kind: string; place: Place; attached: boolean }>();
  for (const file of source.files) for (const type of file.types) {
    const { tokens } = file;
    for (let i = type.body[0]; i <= type.body[1]; i++) if (tokens[i].text === '=' && tokens[i - 1]?.kind === 'id') {
      let end = i; while (end < type.body[1] && tokens[end].text !== ';' && !(file.kotlin && end > i && tokens[end + 1]?.line !== tokens[end].line)) end++;
      const call = callsIn(file, [i + 1, end]).find(item => /DeferredRegister(?:\.\w+)?$/.test(item.receiver) && /^create/.test(item.name)); if (!call) continue;
      const words = call.args[0] ? names(file, call.args[0]) : [], custom = call.args[0] && file.tokens.slice(call.args[0][0], call.args[0][1] + 1).find(token => token.kind === 'string'), kind = call.name === 'createItems' ? 'item' : call.name === 'createBlocks' ? 'block' : /Components/i.test(call.name) ? 'component' : custom ? unquote(custom.text).split(':').at(-1)! : /^(?:ForgeRegistries|NeoForgeRegistries|Registries|BuiltInRegistries|Keys)$/.test(words.at(-1) === 'key' ? words.at(-3) || '' : words.at(-2) || '') ? registryOf(words.at(-1) === 'key' ? words.at(-2) || '' : words.at(-1) || 'unknown') : 'custom';
      registers.set(tokens[i - 1].text, { kind, place: placeOf(type, tokens[i - 1].line, `${tokens[i - 1].text} = DeferredRegister.${call.name}`), attached: false });
    }
  }
  const isRegister = (receiver: string) => registers.get(receiver.split('.').at(-1)!);
  const helpers = new Map<string, { kind: string; at: number }>();
  const everyCall: { method: SourceMethod; call: Call }[] = [];
  const callsOf = new Map<SourceMethod, Call[]>();
  for (const list of source.methods.values()) for (const method of list) { const calls = callsIn(method.file, method.body); callsOf.set(method, calls); for (const call of calls) everyCall.push({ method, call }); }
  for (const file of source.files) for (const type of file.types) {
    // Field initializers hold most registrations, outside any method.
    const inside = file.methods.filter(method => method.body[0] >= type.body[0] && method.body[1] <= type.body[1]), nested = file.types.filter(other => other !== type && other.body[0] > type.body[0] && other.body[1] < type.body[1]);
    const method: SourceMethod = { file, type: type.name, name: '<fields>', params: [], body: type.body, line: type.line, annotations: [], head: type.body }, own = callsIn(file, type.body).filter(call => !inside.some(item => call.at >= item.head[0] && call.at <= item.body[1]) && !nested.some(item => call.at >= item.body[0] && call.at <= item.body[1]));
    if (own.length) { callsOf.set(method, own); for (const call of own) everyCall.push({ method, call }); }
  }
  for (const { method, call } of everyCall) {
    const known = isRegister(call.receiver); if (!known || !/^register/.test(call.name)) continue;
    const first = call.args[0], word = first && first[0] === first[1] ? method.file.tokens[first[0]].text : '', at = method.params.findIndex(param => param.name === word && /^String\??$/.test(param.type));
    if (at >= 0) helpers.set(`${method.type}.${method.name}`, { kind: known.kind, at });
  }
  // Mods often wrap the registration of payloads in a method of their own; its parameters say what each call passes.
  const wrappers = new Map<string, { direction: Payload['direction']; at: number[]; call: string }>();
  for (const { method, call } of everyCall) if ((/^(?:play|configuration)To(?:Server|Client)$/.test(call.name) || call.name === 'registerMessage' && call.args.length >= 5) && method.params.length) {
    const at = (call.name === 'registerMessage' ? [1, 2, 3, 4] : [0, 1, 2]).map(i => call.args[i] ? method.params.findIndex(param => names(method.file, call.args[i]).length === 1 && names(method.file, call.args[i])[0] === param.name) : -1);
    if (at[0] >= 0) { const words = names(method.file, [call.at, call.end]); wrappers.set(`${method.type}.${method.name}`, { direction: /Server$/.test(call.name) || words.some(word => /_TO_SERVER$/.test(word)) ? 'server' : /Client$/.test(call.name) || words.some(word => /_TO_CLIENT$/.test(word)) ? 'client' : null, at, call: call.name }); }
  }
  const ownerOf = (method: SourceMethod, call: Call) => { const owner = call.receiver.split('.').at(-1); return `${!owner || owner === 'this' ? method.type : source.types.get(owner)?.name || owner}.${call.name}`; };
  const register = (kind: string, id: string, place: Place) => { const key = `${kind}:${id}`, list = out.registered.get(key); if (!list) out.registered.set(key, [place]); else if (!list.some(item => item.path === place.path && item.line === place.line)) list.push(place); };
  const listen = (listener: Listener) => out.listeners.push(listener);
  const methodNamed = (from: SourceMethod, range: Range | undefined): SourceMethod | null => {
    if (!range) return null; const words = names(from.file, range), { tokens } = from.file; if (!tokens.slice(range[0], range[1] + 1).some(token => token.text === '::')) return null;
    const name = words.at(-1)!, owner = words.length > 1 && words.at(-2) !== 'this' ? words.at(-2)! : from.type.split('.').at(-1)!, list = source.methods.get(name) || [];
    return list.find(item => item.type.split('.').at(-1) === owner) || (list.length === 1 ? list[0] : null);
  };
  const lambda = (from: SourceMethod, range: Range | undefined): { params: string[]; body: Range } | null => { if (!range) return null; const { tokens } = from.file; for (let i = range[0]; i <= Math.min(range[1], range[0] + 40); i++) if (tokens[i].text === '->') return { params: tokens.slice(range[0], i).filter(token => token.kind === 'id').map(token => token.text), body: [i + 1, range[1]] }; return null; };
  const phaseOf = (method: SourceMethod, body: Range, follow = true): Listener['pre'] => {
    const words = names(method.file, body), at = words.findIndex((word, i) => word === 'Phase' && /^(?:START|END)$/.test(words[i + 1] || ''));
    // The event may be handed on to the method that looks at its phase.
    if (at < 0) { const event = method.params[0]?.name; if (follow && event) for (const call of callsIn(method.file, body)) if (call.args.some(range => names(method.file, range).join() === event)) { const next = target(method, call), found = next && phaseOf(next, next.body, false); if (found) return found; } return null; }
    const compared = method.file.tokens.slice(body[0], body[1] + 1), start = words[at + 1] === 'START', spot = compared.findIndex((token, i) => token.text === 'Phase' && compared[i + 2]?.text === words[at + 1]), before = compared.slice(0, spot), negated = before.slice(before.findLastIndex(token => ['(', '&&', '||', ';', '!'].includes(token.text)) + 1).some(token => token.text === '!='), after = compared.slice(spot, spot + 60), stop = after.findIndex(token => token.text === ';'), early = after.slice(0, stop < 0 ? 60 : stop).some(token => token.text === 'return'); return start === (negated === early) ? 'pre' : 'post'; };
  const listenerOf = (type: string, fallback: Listener['pre']): Pick<Listener, 'event' | 'pre'> => { const name = eventName(type), split = /^(.*)\.(Pre|Post)$/.exec(name); return split ? { event: split[1], pre: split[2] === 'Pre' ? 'pre' : 'post' } : { event: name, pre: fallback }; };

  // ── Events by annotation ──
  for (const file of source.files) for (const method of file.methods) {
    const subscribe = method.annotations.find(item => item.name.split('.').at(-1) === 'SubscribeEvent'); if (!subscribe || !method.params[0]) continue;
    const holder = source.types.get(method.type), marked = holder?.annotations.find(item => item.name.split('.').at(-1) === 'EventBusSubscriber'), words = marked?.args ? names(file, marked.args) : [], options = subscribe.args ? names(file, subscribe.args) : [];
    listen({ ...listenerOf(method.params[0].type, phaseOf(method, method.body)), method: `${method.type}.${method.name}`, bus: marked ? words.includes('MOD') ? 'mod' : /neoforged/.test(file.imports.get('EventBusSubscriber') || '') ? null : 'game' : null, side: words.includes('DEDICATED_SERVER') ? 'server' : words.includes('CLIENT') || file.client ? 'client' : 'both', priority: options[options.indexOf('priority') + 2] && options.includes('priority') ? options.at(options.indexOf('priority') + 2)! : 'NORMAL', cancelled: options.includes('receiveCanceled') || options.includes('receiveCancelled'), place: placeOf(method, method.line, `${method.name}(${method.params[0].type} ${method.params[0].name})`) });
  }
  const typeNamed = (name: string) => source.types.get(name), payloadOf = (name: string, place: Place): Payload => { const key = payloadKey(name); let found = out.payloads.get(key); if (!found) out.payloads.set(key, found = { key, name, id: null, direction: null, encode: null, decode: null, loose: false, mainThread: false, handler: null, place }); return found; };

  // ── Calls ──
  for (const { method, call } of everyCall) {
    const { file } = method, { tokens } = file, place = () => placeOf(method, call.line, `${call.receiver ? call.receiver + '.' : ''}${call.name}(${tokens.slice(call.at + 2, Math.min(call.end, call.at + 14)).map(token => token.text).join('')}`), last = call.receiver.split('.').at(-1)!;
    const known = isRegister(call.receiver);
    if (known && /^register/.test(call.name)) {
      const id = textValue(source, file, call.args[0], method.type);
      if (id !== null) {
        register(known.kind, id, place());
        if (known.kind === 'component') { const body = tokens.slice(call.at, call.end + 1).map(token => token.text), before = tokens.slice(Math.max(0, call.at - 12), call.at), field = before.findLast((token, i) => token.kind === 'id' && before[i + 1]?.text === '=')?.text || id; out.components.set(squeeze(id), { id, name: field, persistent: body.includes('persistent'), synced: body.includes('networkSynchronized'), reads: [], writes: [], removes: [], defaults: false, place: place() }); }
        if (known.kind === 'attachment') { const body = tokens.slice(call.at, call.end + 1).map(token => token.text), at = place(); duty('Held by the game object', at); if (body.includes('serialize') || body.includes('serializable')) duty('Saved with the game object', at); if (body.includes('copyOnDeath') || body.includes('copyHandler')) duty('Kept after death', at); if (body.includes('sync')) duty('Sent to clients', at); }
      } else if (call.args.length === 1 && call.name === 'register') known.attached = true; else if (!helpers.has(`${method.type}.${method.name}`)) out.computedIds++;
    }
    const helper = !known && helpers.get(ownerOf(method, call)); if (helper && call.args[helper.at]) { const id = textValue(source, file, call.args[helper.at], method.type); if (id !== null) register(helper.kind, id, place()); else if (!method.params.some(param => names(file, call.args[helper.at]).includes(param.name))) out.computedIds++; }
    if (/EVENT_BUS$|[bB]us$/.test(last) && call.name === 'addListener' || /EVENT_BUS$|[bB]us$/.test(last) && call.name === 'addGenericListener') {
      const target = call.args.at(-1), handler = methodNamed(method, target), code = lambda(method, target), first = call.args.map(range => names(file, range)), priority = first.find(words => words[0] === 'EventPriority')?.[1] || 'NORMAL', byClass = first.find(words => words.at(-1) === 'class' && /Event/.test(words.join('.'))), cast = target && tokens[target[0]].text === '(' && tokens[target[0] + 1]?.kind === 'id' && code ? tokens.slice(target[0] + 1, target[1]).map(token => token.text).join('').split(')')[0] : '';
      const type = byClass ? byClass.slice(0, -1).join('.') : handler?.params[0]?.type || (/Event/.test(cast) ? cast.replace(/([a-z0-9])[a-z]\w*$/, '$1') && names(file, [target![0], target![1]]).slice(0, code!.params.length - 1).join('.') : '');
      if (type) listen({ ...listenerOf(type, handler ? phaseOf(handler, handler.body) : code ? phaseOf(method, code.body) : null), method: handler ? `${handler.type}.${handler.name}` : `${method.type}.${method.name}`, bus: /EVENT_BUS$/.test(last) ? 'game' : 'mod', side: (handler?.file || file).client ? 'client' : 'both', priority, cancelled: first.some(words => words[0] === 'true'), place: place() });
    }
    // Saved data: a key counts when what holds it is a compound tag.
    if ((nbtRead.test(call.name) || nbtWrite.test(call.name) || call.name === 'remove') && call.args.length && call.receiver && !/^new/.test(call.receiver)) {
      const holder = last.replace(/\(\)$/, ''), chained = last.endsWith('()'), tag = chained ? /^(?:getTag|getOrCreateTag|getPersistentData|getCompound|copyTag|getOrCreateTagElement|getTagElement|getUpdateTag|serializeNBT)$/.test(holder) : nbtType.test(typeOf(method, holder) || '');
      if (tag) {
        const key = textValue(source, file, call.args[0], method.type); if (key === null) { out.computedKeys++; continue; }
        const body = tokens.slice(...method.body).map(token => token.text), item = chained ? /^(?:getTag|getOrCreateTag|getOrCreateTagElement|getTagElement|copyTag)$/.test(holder) : body.some((text, i) => /^(?:getTag|getOrCreateTag|getTagElement|getOrCreateTagElement|copyTag|customData)$/.test(text) && body.slice(Math.max(0, i - 8), i).includes(holder)) || method.params.some(param => /ItemStack$/.test(param.type)) && !/^(?:save|load|read|write|serialize|deserialize)/.test(method.name);
        const domain: Field['domain'] = item ? 'item' : holder === 'getPersistentData' || /^(?:add|read)AdditionalSaveData$|^(?:de)?serializeNBT$|^saveAdditional$/.test(method.name) ? 'entity' : /^(?:save|load|loadAdditional)$/.test(method.name) ? 'world' : 'other';
        let field = out.fields.get(key); if (!field) out.fields.set(key, field = { key, reads: [], writes: [], removes: [], domain }); if (domain === 'item') field.domain = 'item'; const list = call.name === 'remove' ? field.removes : nbtWrite.test(call.name) ? field.writes : field.reads; if (list.length < 6) list.push(place());
        if (item && /CustomData|copyTag|CUSTOM_DATA/.test(body.join(' ')) && nbtRead.test(call.name)) out.customDataReads.add(key);
      }
    }
    if (/^(?:optionalFieldOf|fieldOf|lenientOptionalFieldOf)$/.test(call.name)) { const key = textValue(source, file, call.args[0], method.type); if (key !== null) out.codecFields.set(key, place()); }
    // Payload registration, old and new.
    const direction = (words: string[]): Payload['direction'] => words.some(word => /_TO_SERVER$|^playToServer$|^configurationToServer$/.test(word)) ? 'server' : words.some(word => /_TO_CLIENT$|^playToClient$|^configurationToClient$/.test(word)) ? 'client' : null;
    if (call.name === 'registerMessage' && call.args.length >= 5 && !wrappers.has(`${method.type}.${method.name}`) || call.name === 'messageBuilder') {
      const typed = call.args.find(range => names(file, range).at(-1) === 'class') || (file.kotlin ? call.args.find(range => names(file, range).at(-1) === 'java') : undefined); const words = typed ? names(file, typed).filter(word => word !== 'class' && word !== 'java') : []; if (!words.length) continue;
      const payload = payloadOf(words.at(-1)!, place()); payload.name = words.at(-1)!; payload.place = place(); let end = call.end; if (call.name === 'messageBuilder') { while (tokens[end + 1]?.text === '.') { let k = end + 2; while (k < tokens.length && tokens[k].text !== '(') k++; let depth = 0; for (end = k; end < tokens.length; end++) { if (tokens[end].text === '(') depth++; else if (tokens[end].text === ')' && !--depth) break; } } }
      const all = names(file, [call.at, end]); payload.direction = direction(all) ?? payload.direction; payload.mainThread = all.includes('consumerMainThread');
      const parts = call.name === 'registerMessage' ? { encode: call.args[2], decode: call.args[3], handle: call.args[4] } : Object.fromEntries(callsIn(file, [call.end + 1, end]).flatMap(item => item.name === 'encoder' ? [['encode', item.args[0]]] : item.name === 'decoder' ? [['decode', item.args[0]]] : /^consumer/.test(item.name) ? [['handle', item.args[0]]] : [])) as Record<string, Range | undefined>;
      codec(payload, method, parts.encode, parts.decode); payload.handler = handlerOf(method, parts.handle);
    }
    const wrapper = wrappers.get(ownerOf(method, call)), given = wrapper && ((i: number): Range | undefined => wrapper.at[i] >= 0 ? call.args[wrapper.at[i]] : undefined);
    if (wrapper && given?.(0)) {
      const words = names(file, given(0)).filter(word => word !== 'class' && word !== 'java'), owner = wrapper.call === 'registerMessage' || words.length < 2 ? words.at(-1)! : words.at(-2)!; if (!owner) continue; const payload = payloadOf(owner, place()); payload.name = owner; payload.place = place(); payload.direction = wrapper.direction ?? direction(names(file, [call.at, call.end]));
      if (wrapper.call === 'registerMessage') { codec(payload, method, given(1), given(2)); payload.handler = handlerOf(method, given(3)); } else { payload.mainThread = true; streamCodec(payload, owner, names(file, given(1)).at(-1) || 'STREAM_CODEC'); payload.handler = handlerOf(method, given(2)); }
    }
    if (/^(?:play|common|configuration)(?:ToServer|ToClient|Bidirectional)$/.test(call.name) && call.args.length >= 2 && !wrappers.has(`${method.type}.${method.name}`)) {
      const words = names(file, call.args[0]), owner = words.length > 1 ? words.at(-2)! : method.type.split('.').at(-1)!, payload = payloadOf(owner, place()); payload.name = owner; payload.place = place(); payload.direction = /Server$/.test(call.name) ? 'server' : /Client$/.test(call.name) ? 'client' : null; payload.mainThread = !tokens.slice(Math.max(0, call.at - 60), call.at).some(token => token.text === 'NETWORK');
      streamCodec(payload, owner, names(file, call.args[1]).at(-1) || 'STREAM_CODEC'); payload.handler = handlerOf(method, call.args[2]);
    }
    if (/^(?:addProvider)$/.test(call.name)) { const words = tokens.slice(call.at, call.end + 1), at = words.findIndex(token => token.text === 'new' || token.text === '::'); const name = words[at]?.text === '::' ? words[at - 1]?.text : words[at + 1]?.text; if (name) out.providers.set(name, place()); }
    // Responsibilities of state that a capability or an attachment carries.
    if (call.name === 'invalidate' && /apability|ptional|andler|lazy|holder/i.test(call.receiver) || call.name === 'invalidateCapabilities' || call.name === 'invalidateCaps') duty('Withdrawn when it goes away', place());
    if (call.name === 'getCapability') duty('Looked up through a capability', place()); if (/^(?:getData|setData)$/.test(call.name) && call.args.length && !/[tT]ag|[jJ]son|entityData|\(\)$/.test(last) && names(file, call.args[0]).some(word => /^[A-Z][A-Z0-9_]+$/.test(word))) duty('Held by the game object', place());
    if (/^(?:registerBlockEntity|registerBlock|registerItem|registerEntity)$/.test(call.name) && names(file, call.args[0]).includes('Capabilities') || call.name === 'attach' || call.name === 'addCapability') duty('Offered as a capability', place());
    if (/^(?:setDirty|setChanged)$/.test(call.name)) duty('Marked as changed', place());
    // Components read and written on stacks.
    if (/^(?:get|set|has|remove|getOrDefault|update)$/.test(call.name) && call.args.length && call.receiver) { const name = names(file, call.args[0]).findLast(word => word !== 'get' && word !== 'value'); if (name && /^[A-Z][A-Z0-9_]+$/.test(name)) pendingComponents.push({ name, kind: call.name, place: place() }); }
    if (/^(?:sendToServer|send|sendToPlayer|sendToAll|sendTo|sendToPlayersTrackingEntityAndSelf|sendToPlayersTrackingEntity|sendToAllPlayers|reply)$/.test(call.name)) sends.push({ method, call });
  }
  for (const [name, register] of registers) out.registers.push({ name, ...register });
  for (const use of pendingComponents) for (const component of out.components.values()) if (component.name === use.name) { const list = use.kind === 'set' || use.kind === 'update' ? component.writes : use.kind === 'remove' ? component.removes : component.reads; if (list.length < 6) list.push(use.place); if (use.kind === 'getOrDefault') component.defaults = true; }

  // ── What is sent from where: screens to the server, handlers back to the client ──
  const sentBy = new Map<string, string[]>();
  for (const { method, call } of sends) {
    const words = names(method.file, [call.at, call.end]), name = words.find(word => /^[A-Z]/.test(word) && (out.payloads.has(payloadKey(word)) || typeNamed(word)?.supers.includes('CustomPacketPayload'))); if (!name) continue; const key = payloadKey(name), from = `${method.type}.${method.name}`;
    sentBy.set(from, [...sentBy.get(from) || [], key]); const holder = typeNamed(method.type.split('.')[0]), screen = holder && (holder.supers.some(parent => /Screen(?:$|<)/.test(parent)) || /Screen$/.test(holder.name));
    if (screen && call.name === 'sendToServer') out.actions.push({ screen: holder!.name, action: method.name === '<fields>' ? '' : method.name, payload: key, place: placeOf(method, call.line, `sendToServer(${name}`) });
  }
  function reached(from: SourceMethod, depth: number, seen = new Set<string>()): string[] { const id = `${from.type}.${from.name}`; if (seen.has(id) || depth < 0) return []; seen.add(id); return [...sentBy.get(id) || [], ...(callsOf.get(from) || []).flatMap(call => { const next = target(from, call); return next ? reached(next, depth - 1, seen) : []; })]; }
  function target(from: SourceMethod, call: Call): SourceMethod | null { const list = source.methods.get(call.name) || [], owner = call.receiver.split('.').at(-1) || from.type.split('.').at(-1)!; return list.find(item => item.type.split('.').at(-1) === (owner === 'this' ? from.type.split('.').at(-1) : owner)) || (list.length === 1 && call.receiver ? list[0] : null); }
  for (const payload of out.payloads.values()) if (payload.handler) { const at = handlerMethods.get(payload.handler); if (at) payload.handler.replies = [...new Set(reached(at, 3))]; }

  // ── Lifecycle responsibilities that events carry ──
  for (const listener of out.listeners) {
    const { event } = listener, body = source.methods.get(listener.method.split('.').at(-1)!)?.find(item => `${item.type}.${item.name}` === listener.method), sending = body && (reached(body, 3).length > 0 || (callsOf.get(body) || []).some(call => /sync/i.test(call.name)));
    if (event === 'AttachCapabilitiesEvent') duty('Held by the game object', listener.place); if (event === 'RegisterCapabilitiesEvent') duty('Offered as a capability', listener.place); if (event === 'PlayerEvent.Clone') duty('Kept after death', listener.place);
    if (sending) for (const [name, label] of [['PlayerEvent.PlayerLoggedInEvent', 'Sent to clients at login'], ['PlayerEvent.PlayerRespawnEvent', 'Sent to clients after respawn'], ['PlayerEvent.PlayerChangedDimensionEvent', 'Sent to clients after changing dimension'], ['PlayerEvent.StartTracking', 'Sent to players who come near']]) if (event === name) duty(label, listener.place);
  }
  for (const type of new Set(source.types.values())) if (type.supers.some(parent => /^ICapabilitySerializable$|^INBTSerializable$/.test(parent))) duty('Saved with the game object', placeOf(type, type.line, `${type.name} implements ${type.supers.join(', ')}`));
  return out;

  function codec(payload: Payload, from: SourceMethod, encode: Range | undefined, decode: Range | undefined) {
    const read = (range: Range | undefined, verb: 'write' | 'read'): string[] | null => {
      const method = methodNamed(from, range), code = method ? { file: method.file, body: method.body } : (inner => inner && { file: from.file, body: inner.body })(lambda(from, range)); let body = code;
      if (!body && range) { const words = names(from.file, range), owner = words.at(-1) === 'new' || !words.length ? payload.name : words.at(-2) || payload.name, made = source.methods.get(owner)?.find(item => item.type.split('.').at(-1) === owner && item.params.some(param => /ByteBuf$/.test(param.type))) || source.types.get(owner)?.file.methods.find(item => item.name === owner && item.params.some(param => /ByteBuf$/.test(param.type))); if (made) body = { file: made.file, body: made.body }; }
      return body ? fieldsOf(body.file, body.body, verb, payload) : null;
    };
    payload.encode = read(encode, 'write'); payload.decode = read(decode, 'read');
  }
  function fieldsOf(file: SourceMethod['file'], body: Range, verb: 'write' | 'read', payload: Payload): string[] {
    // Values read inside a condition or loop have no fixed order, so the result is only compared loosely.
    if (file.tokens.slice(body[0], body[1] + 1).some(token => token.kind === 'id' && /^(?:if|for|while|switch|when)$/.test(token.text) || token.text === '?')) payload.loose = true;
    const list: string[] = []; let skip = -1;
    // Kotlin and Java evaluate nested reads in the order they are written.
    for (const call of callsIn(file, body)) { if (call.at <= skip || !call.name.startsWith(verb) || call.name.length === verb.length || !/^[A-Z]/.test(call.name[verb.length])) continue; const word = call.name.slice(verb.length), kind = wireOf(word); if (!wire[squeeze(word)]) payload.loose = true; const bound = kind === 'string' && call.args.at(-1) && /^\d+$/.test(file.tokens[call.args.at(-1)![0]].text) ? `(${file.tokens[call.args.at(-1)![0]].text})` : ''; list.push(kind + bound); if (/^(?:list|map|optional)$/.test(kind)) skip = call.end; }
    return list;
  }
  function streamCodec(payload: Payload, owner: string, field: string) {
    const type = source.types.get(owner); if (!type) return; const { tokens } = type.file, at = tokens.findIndex((token, i) => i >= type.body[0] && i <= type.body[1] && token.text === field && tokens[i + 1]?.text === '='); if (at < 0) return;
    let end = at; while (end < type.body[1] && tokens[end].text !== ';') end++; const calls = callsIn(type.file, [at, end]), method: SourceMethod = { file: type.file, type: type.name, name: '<fields>', params: [], body: type.body, line: tokens[at].line, annotations: [], head: type.body };
    const composite = calls.find(call => call.name === 'composite'); if (composite) {
      const list = composite.args.filter((_range, i) => i % 2 === 0 && i < composite.args.length - 1).map(range => { const words = names(type.file, range), known = words.findIndex(word => word === 'ByteBufCodecs' || /_?STREAM_CODEC$/.test(word)), inner = callsIn(type.file, range); const wrap = inner.find(call => /^(?:list|collection|map|optional)$/.test(call.name)); if (wrap) return wireOf(wrap.name); const word = words[known] === 'ByteBufCodecs' ? words[known + 1] : words[known - 1] || words[0], limit = inner.find(call => call.name === 'stringUtf8')?.args[0]; return wireOf(word || '') + (limit ? `(${tokens[limit[0]].text})` : ''); });
      payload.encode = payload.decode = list; return;
    }
    const pair = calls.find(call => /^(?:of|ofMember|codec)$/.test(call.name) && call.args.length === 2); if (pair) codec(payload, method, pair.args[0], pair.args[1]);
  }
  function handlerOf(from: SourceMethod, range: Range | undefined): Handler | null {
    let method = methodNamed(from, range); const code = method ? null : lambda(from, range);
    // A lambda that only passes the call on is followed to where the work is done.
    if (!method && code) { const inner = callsIn(from.file, code.body)[0], next = inner && (source.methods.get(inner.name) || []).find(item => item.type.split('.').at(-1) === inner.receiver.split('.').at(-1)); if (next) method = next; }
    const file = method?.file || from.file, body = method?.body || code?.body; if (!body) return null;
    const words = names(file, body), all = callsIn(file, body);
    // What the handler does may lie a few calls deeper.
    const seen = new Set<SourceMethod>(); let layer: { from: SourceMethod; calls: Call[] }[] = [{ from: method || from, calls: all.slice() }];
    for (let depth = 0; depth < 3; depth++) { const deeper: typeof layer = []; for (const { from: at, calls } of layer) for (const call of calls) { const next = target(at, call); if (!next || seen.has(next) || seen.size > 200) continue; seen.add(next); const inner = callsOf.get(next) || []; all.push(...inner); deeper.push({ from: next, calls: inner }); } layer = deeper; }
    const handler: Handler = { place: placeOf({ file }, method?.line || file.tokens[body[0]]?.line || from.line, method ? `${method.type}.${method.name}` : 'handler'), scheduled: all.some(call => /^(?:enqueue|execute$|schedule|runOnMain|submit)/i.test(call.name)), checks: [...new Set(all.filter(call => permissions.test(call.name)).map(call => call.name).concat(names(file, body).filter(word => word === 'containerMenu')))].slice(0, 6), touchesGame: words.some(word => /^(?:getSender|player|level|getLevel|serverLevel|getInventory|containerMenu)$/.test(word)), sender: words.includes('getSender') || words.includes('player'), replies: [], changes: all.some(call => /^(?:set|add|give|remove|teleport|hurt|heal|spawn|drop|place|destroy|consume|shrink|grow|open)/.test(call.name)) };
    if (method) handlerMethods.set(handler, method); return handler;
  }
}
