import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = async (path: string) => readFile(new URL('../' + path, import.meta.url), 'utf8');

test('desktop provider surfaces consume the broker registry and typed schemas', async () => {
  const [connections, named, bridge, workbenchState, projects, session, options, knowledge, chat] = await Promise.all([
    source('qml/ConnectionsSettings.qml'), source('qml/NamedConnections.qml'), source('qml/LiteLlmBridge.qml'), source('qml/WorkbenchState.qml'), source('qml/Projects.qml'), source('qml/NewSession.qml'), source('qml/ProviderOptionsEditor.qml'),
    source('qml/KnowledgeSettings.qml'), source('qml/Chat.qml'),
  ]);
  assert.match(connections, /App\.state\.providerOrder/);
  // A list of the broker's is not an Array in Qt 6.12's JavaScript, so its length decides.
  assert.match(named, /selectedVariant\.auth\?\.length/);
  assert.doesNotMatch(named, /Array\.isArray/);
  assert.match(named, /expectedRevision/);
  assert.match(named, /LiteLlmBridge \{/);
  for (const method of ['status', 'stop', 'runtime', 'install', 'remove', 'cancel']) assert.ok(bridge.includes(`providerBridge.${method}`), method);
  assert.match(named, /endpointValue\.authHeader/);
  assert.match(workbenchState, /originalFilesFor/);
  assert.match(projects, /providerTraits/);
  assert.match(session, /providerTrait\.optionsSchema/);
  assert.match(session, /providerOptions:sessionForm\.providerOptions/);
  for (const type of ['boolean', 'number', 'string', 'enum', 'string-list']) assert.match(options, new RegExp(type));
  for (const provider of ['perplexity', 'voyage', 'azure_openai', 'openrouter', 'litellm', 'xai', 'edenai', 'huggingface']) assert.match(knowledge, new RegExp(provider));
  assert.match(chat, /id:"edenai",label:"Eden AI"/);
  assert.match(chat, /video\/generation_async\/bytedance/);
  assert.match(chat, /params\.originalFiles=originalFiles\.map\(file=>file\.id\)/);
});
