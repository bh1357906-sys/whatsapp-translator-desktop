'use strict';
// 翻译引擎：各家接口的请求写法、参数不被接受时自动换写法、模型被停用时换模型、主引擎出错时用备用引擎
// 这里的“假接口”按各家官方文档 / 真实报错的样子来写（2026-12 核对），不连真网络
const test = require('node:test');
const assert = require('node:assert');
const S = require('../core/service');

function makeSvc(initialSettings) {
  const store = initialSettings ? { settings: initialSettings } : {};
  const logs = [];
  const storage = { loadJSON: async (n, f) => (n in store ? store[n] : f), saveJSON: async (n, v) => (store[n] = v) };
  const svc = S.createService({ storage, log: (e) => logs.push(e) });
  return { svc, store, logs };
}

// 装一个假接口：handler(call) 返回 { status?, body } 或抛错（= 网络不通）。返回记录下来的所有请求
function fakeApi(handler) {
  const calls = [];
  S.setFetch(async (url, init) => {
    const multipart = init.body && typeof init.body === 'object' && Array.isArray(init.body.parts);
    const body = multipart ? Object.fromEntries(init.body.parts.map((p) => [p.name, p.bytes ? '<bytes>' : p.value])) : JSON.parse(init.body);
    const host = new URL(url).hostname;
    const call = { url, host, body, auth: init.headers.Authorization };
    calls.push(call);
    const r = await handler(call);
    const status = r.status || 200;
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
  });
  return calls;
}
const reply = (content, more) => ({ body: { choices: [{ message: { role: 'assistant', content, refusal: null, ...((more && more.message) || {}) }, finish_reason: (more && more.finish) || 'stop' }], usage: { total_tokens: 7, ...((more && more.usage) || {}) } } });
const apiErr = (status, message, param, code, type) => ({ status, body: { error: { message, type: type || 'invalid_request_error', param: param || null, code: code || null } } });
const OPENAI = 'api.openai.com';
const DEEPSEEK = 'api.deepseek.com';
const GROQ = 'api.groq.com';

// OpenAI 新型号（GPT-6 系列）在 Chat Completions 里的规矩
function openaiRules(call, o) {
  const opt = { models: ['gpt-6.1-terra', 'gpt-6-luna'], allowNone: true, ...(o || {}) };
  const b = call.body;
  if (!opt.models.includes(b.model)) return apiErr(404, 'The model `' + b.model + '` does not exist or you do not have access to it.', null, 'model_not_found');
  if ('max_tokens' in b) return apiErr(400, "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", 'max_tokens', 'unsupported_parameter');
  if ('thinking' in b) return apiErr(400, 'Unrecognized request argument supplied: thinking');
  if (b.reasoning_effort === 'none' && !opt.allowNone) return apiErr(400, "Unsupported value: 'reasoning_effort' does not support 'none' with this model. Supported values are: 'low', 'medium', 'high', 'xhigh', and 'max'.", 'reasoning_effort', 'unsupported_value');
  const thinking = b.reasoning_effort !== 'none';
  if ('temperature' in b && (thinking || b.temperature !== 1)) return apiErr(thinking ? 400 : 500, thinking ? "Unsupported value: 'temperature' does not support " + b.temperature + ' with this model. Only the default (1) value is supported.' : 'The server had an error while processing your request. Sorry about that!', thinking ? 'temperature' : null, thinking ? 'unsupported_value' : null, thinking ? undefined : 'server_error');
  // 思考的字数也算在上限里：上限太小就一个字都输出不了
  if (thinking && b.max_completion_tokens !== undefined && b.max_completion_tokens < 4000) return reply('', { finish: 'length', usage: { completion_tokens_details: { reasoning_tokens: b.max_completion_tokens } } });
  return null;
}

test('错误归类：各家真实报错的样子', () => {
  const k = (status, body) => S.httpKind(status, S.parseApiError(JSON.stringify(body)));
  // OpenAI
  assert.equal(k(404, { error: { message: 'The model `gpt-4o-mini` does not exist or you do not have access to it.', type: 'invalid_request_error', param: null, code: 'model_not_found' } }), 'model');
  assert.equal(k(404, { error: { message: 'The model `gpt-4o-mini` has been deprecated, learn more here: https://platform.openai.com/docs/deprecations', type: 'invalid_request_error', param: null, code: 'model_not_found' } }), 'model');
  assert.equal(k(403, { error: { message: 'Project `proj_abc` does not have access to model `gpt-6.1-terra`', type: 'invalid_request_error', param: null, code: 'model_not_found' } }), 'model');
  assert.equal(k(400, { error: { message: 'Your organization must be verified to use the model `gpt-6.1-terra`. Please go to: https://platform.openai.com/settings/organization/general', type: 'invalid_request_error', param: null, code: null } }), 'model');
  assert.equal(k(429, { error: { message: 'You exceeded your current quota, please check your plan and billing details.', type: 'insufficient_quota', param: null, code: 'insufficient_quota' } }), 'balance');
  assert.equal(k(429, { error: { message: 'Rate limit reached for gpt-6.1-terra in organization org-x on requests per min (RPM): Limit 5000', type: 'requests', param: null, code: 'rate_limit_exceeded' } }), 'rate');
  assert.equal(k(403, { error: { code: 'unsupported_country_region_territory', message: 'Country, region, or territory not supported', param: null, type: 'request_forbidden' } }), 'region');
  assert.equal(k(401, { error: { message: 'Incorrect API key provided: sk-xxxx.', type: 'invalid_request_error', param: null, code: 'invalid_api_key' } }), 'auth');
  assert.equal(k(500, { error: { message: 'The server had an error while processing your request. Sorry about that!', type: 'server_error', param: null, code: null } }), 'server');
  // 参数不被接受不是“模型没了”（这两句里也有 model、not supported 这些字眼）
  assert.equal(k(400, { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", type: 'invalid_request_error', param: 'max_tokens', code: 'unsupported_parameter' } }), 'bad');
  assert.equal(k(400, { error: { message: "Unsupported value: 'temperature' does not support 0.3 with this model. Only the default (1) value is supported.", type: 'invalid_request_error', param: 'temperature', code: 'unsupported_value' } }), 'bad');
  assert.equal(k(400, { error: { message: "This model's maximum context length is 1050000 tokens. However, your messages resulted in 2000000 tokens.", type: 'invalid_request_error', param: 'messages', code: 'context_length_exceeded' } }), 'bad');
  // DeepSeek
  assert.equal(k(400, { error: { message: 'Model Not Exist', type: 'invalid_request_error', param: null, code: 'invalid_request_error' } }), 'model');
  assert.equal(k(402, { error: { message: 'Insufficient Balance', type: 'unknown_error', param: null, code: 'invalid_request_error' } }), 'balance');
  assert.equal(k(401, { error: { message: 'Authentication Fails, Your api key: ****abcd is invalid', type: 'authentication_error', param: null, code: 'invalid_request_error' } }), 'auth');
  assert.equal(k(400, { error: { message: 'Content Exists Risk', type: 'invalid_request_error', param: null, code: 'invalid_request_error' } }), 'bad');
  // Groq
  assert.equal(k(400, { error: { message: 'The model `whisper-large-v3-turbo` has been decommissioned and is no longer supported. Please refer to https://console.groq.com/docs/deprecations', type: 'invalid_request_error', code: 'model_decommissioned' } }), 'model');
  assert.equal(k(429, { error: { message: 'Rate limit reached for model `whisper-large-v3-turbo` in organization `org_x` service tier `on_demand` on seconds of audio per hour (ASPH): Limit 7200', type: 'seconds', code: 'rate_limit_exceeded' } }), 'rate');
  // Gemini（数组包着）
  assert.equal(S.httpKind(404, S.parseApiError(JSON.stringify([{ error: { code: 404, message: 'models/gemini-2.5-flash is not found for API version v1beta, or is not supported for generateContent.', status: 'NOT_FOUND' } }]))), 'model');
  // 不是 JSON 也不出错
  assert.equal(S.httpKind(502, S.parseApiError('<html>Bad Gateway</html>')), 'server');
  assert.equal(S.httpKind(400, S.parseApiError('')), 'bad');
});

test('请求写法：DeepSeek 旧名字 / Gemini / 自定义接口 和 0.9.10 发出去的一模一样；OpenAI 新型号、DeepSeek 新名字用各自的写法', () => {
  const o = { system: 'SYS', prompt: 'hello' };
  // 0.9.10 的写法（字段和顺序都不变）
  const legacy = (model, temperature, max) => JSON.stringify({ model, messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'hello' }], temperature, max_tokens: max, stream: false });
  const body = (cfg, opts) => JSON.stringify(S.chatBody(cfg, { ...o, ...(opts || {}) }, S.quirksFor(cfg)));
  assert.equal(body({ engine: 'deepseek', model: 'deepseek-chat' }), legacy('deepseek-chat', 0.3, 2048));
  assert.equal(body({ engine: 'deepseek', model: 'deepseek-chat' }, { temperature: 0, maxTokens: 64 }), legacy('deepseek-chat', 0, 64));
  assert.equal(body({ engine: 'gemini', model: 'gemini-2.5-flash' }), legacy('gemini-2.5-flash', 0.3, 2048));
  assert.equal(body({ engine: 'custom', model: 'qwen-plus' }, { temperature: 0.8 }), legacy('qwen-plus', 0.8, 2048));
  assert.equal(body({ engine: 'openai', model: 'gpt-4o-mini' }), legacy('gpt-4o-mini', 0.3, 2048)); // 老型号还是老写法
  // OpenAI 新型号：max_completion_tokens、关掉思考、不发温度
  for (const model of ['gpt-6.1-terra', 'gpt-6-luna', 'gpt-6.2-sol', 'gpt-5.4-mini', 'openai/gpt-6.1-terra']) {
    const b = S.chatBody({ engine: 'openai', model }, { ...o, temperature: 0 }, S.quirksFor({ engine: 'openai', model }));
    assert.deepEqual(Object.keys(b), ['model', 'messages', 'max_completion_tokens', 'reasoning_effort', 'stream'], model);
    assert.equal(b.reasoning_effort, 'none');
    assert.equal(b.max_completion_tokens, 2048);
    assert.equal(b.stream, false);
  }
  // DeepSeek 新名字：默认开着思考，要明确关掉
  const d = S.chatBody({ engine: 'deepseek', model: 'deepseek-flash' }, o, S.quirksFor({ engine: 'deepseek', model: 'deepseek-flash' }));
  assert.deepEqual(d.thinking, { type: 'disabled' });
  assert.equal(d.temperature, 0.3);
  assert.equal(d.max_tokens, 2048);
  // 识图：内容数组原样带上
  const img = S.chatBody({ engine: 'openai', model: 'gpt-6.1-terra' }, { system: 'S', prompt: '', userContent: [{ type: 'text', text: 't' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }], maxTokens: 3000 }, S.quirksFor({ engine: 'openai', model: 'gpt-6.1-terra' }));
  assert.equal(img.messages[1].content[1].type, 'image_url');
  assert.equal(img.max_completion_tokens, 3000);
});

test('OpenAI 做主引擎：第一次请求就是对的写法（不用试错），发送和接收都正常', async () => {
  const { svc } = makeSvc();
  await svc.patch({ apiKeys: { openai: 'sk-o' } });
  assert.equal((await svc.load()).engine, 'openai'); // 新装默认就是 OpenAI
  const calls = fakeApi((c) => {
    assert.equal(c.host, OPENAI);
    assert.equal(c.auth, 'Bearer sk-o');
    const bad = openaiRules(c);
    if (bad) return bad;
    return reply(/into natural English/.test(c.body.messages[0].content) ? 'Hello, friend' : '[[LANG: English]]\n你好，朋友');
  });
  try {
    const out = await svc.translate({ text: '你好朋友', mode: 'send', targetLang: 'English' });
    assert.equal(out.text, 'Hello, friend');
    assert.equal(out.notice, null);
    const back = await svc.translate({ text: 'Hello, friend!!', mode: 'read' });
    assert.equal(back.text, '你好，朋友');
    assert.equal(calls.length, 2); // 两次翻译 = 两次请求，没有多余的失败请求
    assert.ok(calls.every((c) => c.url === 'https://api.openai.com/v1/chat/completions' && c.body.model === 'gpt-6-luna' && c.body.reasoning_effort === 'none' && !('temperature' in c.body) && !('max_tokens' in c.body)));
    // “测试连接”会说明实际用的是哪个模型（能关掉思考的型号不会多出那句提醒）
    const t = await svc.settingsHandlers['st:test']({});
    assert.match(t, /模型：gpt-6-luna/);
    assert.ok(!/思考|用不了/.test(t));
  } finally {
    S.setFetch(null);
  }
});

test('接口点名说某个参数不接受：换个写法立刻重发，并且记住（之后不再踩同一个坑）', async () => {
  const { svc, logs } = makeSvc();
  await svc.patch({ engine: 'openai', model: 'gpt-6.2-sol', apiKeys: { openai: 'sk-o' } });
  // 这个型号不能完全不思考（reasoning_effort: none 不接受）
  const calls = fakeApi((c) => openaiRules(c, { models: ['gpt-6.2-sol'], allowNone: false }) || reply('Hello'));
  try {
    const r = await svc.translate({ text: '你好', mode: 'send', targetLang: 'English' });
    assert.equal(r.text, 'Hello');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.reasoning_effort, 'none');
    assert.equal(calls[1].body.reasoning_effort, 'low'); // 退一步用最低的一档
    assert.ok(calls[1].body.max_completion_tokens >= 8000); // 思考也占字数，上限放宽
    assert.ok(!('temperature' in calls[1].body));
    // 第二条消息：直接用学到的写法，一次就成
    await svc.translate({ text: '谢谢', mode: 'send', targetLang: 'English' });
    assert.equal(calls.length, 3);
    assert.equal(calls[2].body.reasoning_effort, 'low');
    assert.ok(logs.some((l) => l.ev === 'adapt' && /reasoning_effort/.test(l.change)));
    // “测试连接”会提醒：这个型号关不掉思考
    const t = await svc.settingsHandlers['st:test']({});
    assert.match(t, /模型：gpt-6\.2-sol/);
    assert.match(t, /不能关掉“思考”/);
  } finally {
    S.setFetch(null);
  }

  // 自定义接口接了一个只认 max_completion_tokens、不认 temperature 的模型：老写法发过去 → 两次点名 → 都改掉
  const b = makeSvc();
  await b.svc.patch({ engine: 'custom', apiBase: 'https://gateway.example.com/v1', model: 'some-new-model', apiKeys: { custom: 'k' } });
  const calls2 = fakeApi((c) => {
    if ('max_tokens' in c.body) return apiErr(400, "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", 'max_tokens', 'unsupported_parameter');
    if ('temperature' in c.body) return apiErr(400, "Unsupported value: 'temperature' does not support 0.3 with this model. Only the default (1) value is supported.", 'temperature', 'unsupported_value');
    return reply('Hello');
  });
  try {
    assert.equal((await b.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' })).text, 'Hello');
    assert.equal(calls2.length, 3);
    assert.deepEqual(Object.keys(calls2[2].body), ['model', 'messages', 'max_completion_tokens', 'stream']);
    await b.svc.translate({ text: '再见', mode: 'send', targetLang: 'English' });
    assert.equal(calls2.length, 4);
  } finally {
    S.setFetch(null);
  }

  // 老接口不认 max_completion_tokens（两种写法都不认 → 干脆不限制字数），也能自己适应
  const c3 = makeSvc();
  await c3.svc.patch({ engine: 'custom', apiBase: 'https://old.example.com/v1', model: 'gpt-9-x', apiKeys: { custom: 'k' } });
  const calls3 = fakeApi((c) => {
    if ('max_completion_tokens' in c.body) return apiErr(400, 'Unrecognized request argument supplied: max_completion_tokens');
    if ('reasoning_effort' in c.body) return apiErr(400, 'Unrecognized request argument supplied: reasoning_effort');
    if ('max_tokens' in c.body) return apiErr(422, 'max_tokens: extra fields not permitted');
    return reply('Hello');
  });
  try {
    assert.equal((await c3.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' })).text, 'Hello');
    assert.deepEqual(Object.keys(calls3[calls3.length - 1].body), ['model', 'messages', 'stream']);
  } finally {
    S.setFetch(null);
  }
});

test('接口只说“请求有问题”、没说是哪个参数：退回最朴素的写法试一次；朴素写法也不行就报原来的错、写法不变', async () => {
  const { svc, logs } = makeSvc();
  await svc.patch({ engine: 'deepseek', model: 'deepseek-flash', apiKeys: { deepseek: 'sk-d' } });
  let strict = true;
  const calls = fakeApi((c) => {
    if (strict && 'thinking' in c.body) return apiErr(400, 'Invalid request body format.');
    if (/违禁/.test(JSON.stringify(c.body.messages))) return apiErr(400, 'Content Exists Risk');
    return reply('Hello');
  });
  try {
    assert.equal((await svc.translate({ text: '你好', mode: 'send', targetLang: 'English' })).text, 'Hello');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].body.thinking, { type: 'disabled' });
    assert.deepEqual(Object.keys(calls[1].body), ['model', 'messages', 'temperature', 'max_tokens', 'stream']); // 朴素写法 = 0.9.10 的写法
    assert.ok(logs.some((l) => l.ev === 'adapt' && /朴素/.test(l.change)));
    await svc.translate({ text: '谢谢', mode: 'send', targetLang: 'English' });
    assert.equal(calls.length, 3); // 记住了
  } finally {
    S.setFetch(null);
  }
  // 问题不在参数上（内容被服务商拦了）：多试一次朴素写法没用 → 报原来的错；下一条正常的消息还是用原来的写法
  const b = makeSvc();
  await b.svc.patch({ engine: 'deepseek', model: 'deepseek-flash', apiKeys: { deepseek: 'sk-d' } });
  strict = false;
  const calls2 = fakeApi((c) => (/违禁/.test(JSON.stringify(c.body.messages)) ? apiErr(400, 'Content Exists Risk') : reply('Hello')));
  try {
    await assert.rejects(() => b.svc.translate({ text: '违禁内容', mode: 'send', targetLang: 'English' }), /Content Exists Risk/);
    assert.equal(calls2.length, 2);
    await b.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' });
    assert.deepEqual(calls2[2].body.thinking, { type: 'disabled' }); // 写法没被改坏
  } finally {
    S.setFetch(null);
  }
});

test('空的回答不当成“翻译好了”：思考把字数占满 → 放宽上限再来；始终是空的 → 报错（不会悄悄没有译文）', async () => {
  // 思考关不掉、又没点名参数的假想情况：第一次回答是空的（finish_reason=length）
  const { svc } = makeSvc();
  await svc.patch({ engine: 'custom', apiBase: 'https://x.example.com/v1', model: 'thinker', apiKeys: { custom: 'k' } });
  const calls = fakeApi((c) => (c.body.max_tokens < 8000 ? reply('', { finish: 'length', usage: { completion_tokens_details: { reasoning_tokens: 2048 } } }) : reply('[[LANG: English]]\n你好')));
  try {
    const r = await svc.translate({ text: 'Hello there', mode: 'read' });
    assert.equal(r.text, '你好');
    assert.equal(calls.length, 2);
    assert.ok(calls[1].body.max_tokens >= 8192);
  } finally {
    S.setFetch(null);
  }
  // 一直是空的：报错，而且不写进缓存（以前会被当成“这条不用翻译”）
  const b = makeSvc();
  await b.svc.patch({ engine: 'custom', apiBase: 'https://y.example.com/v1', model: 'm', apiKeys: { custom: 'k' } });
  let n = 0;
  fakeApi(() => (n++ < 4 ? reply('') : reply('[[LANG: English]]\n你好')));
  try {
    // 用 dictate 之外最快的路径：send 只重试 1 次
    await assert.rejects(() => b.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' }), /没有返回内容/);
  } finally {
    S.setFetch(null);
  }
  // 模型明确拒绝：报“拒绝”，不重试
  const c = makeSvc();
  await c.svc.patch({ engine: 'custom', apiBase: 'https://z.example.com/v1', model: 'm', apiKeys: { custom: 'k' } });
  const calls3 = fakeApi(() => reply(null, { message: { refusal: "I'm sorry, I can't help with that." } }));
  try {
    await assert.rejects(() => c.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' }), /拒绝/);
    assert.equal(calls3.length, 1);
  } finally {
    S.setFetch(null);
  }
});

test('DeepSeek 旧名字：现在照常用、请求不变；哪天被关了自动换成新名字（并关掉思考），之后一直用新名字', async () => {
  const { svc, logs } = makeSvc();
  await svc.patch({ engine: 'deepseek', apiKeys: { deepseek: 'sk-d' } });
  let retired = false;
  const calls = fakeApi((c) => {
    assert.equal(c.host, DEEPSEEK);
    if (retired && c.body.model === 'deepseek-chat') return apiErr(400, 'Model Not Exist');
    return reply('Hello');
  });
  try {
    const r1 = await svc.translate({ text: '你好', mode: 'send', targetLang: 'English' });
    assert.equal(r1.text, 'Hello');
    assert.equal(calls.length, 1);
    assert.deepEqual(Object.keys(calls[0].body), ['model', 'messages', 'temperature', 'max_tokens', 'stream']);
    assert.equal(calls[0].body.model, 'deepseek-chat');
    retired = true;
    const r2 = await svc.translate({ text: '谢谢', mode: 'send', targetLang: 'English' });
    assert.equal(r2.text, 'Hello');
    assert.equal(r2.notice, null); // 同一个模型换了个名字，不打扰用户
    assert.equal(calls.length, 3);
    assert.equal(calls[2].body.model, 'deepseek-flash');
    assert.deepEqual(calls[2].body.thinking, { type: 'disabled' });
    await svc.translate({ text: '再见', mode: 'send', targetLang: 'English' });
    assert.equal(calls.length, 4); // 直接用新名字，不再先撞一次墙
    assert.equal(calls[3].body.model, 'deepseek-flash');
    assert.ok(logs.some((l) => l.ev === 'model-swap' && l.from === 'deepseek-chat' && l.to === 'deepseek-flash'));
  } finally {
    S.setFetch(null);
  }
  // 关掉旧名字时报的是一句说不清的话（文档没写会报什么）：也会换新名字试
  const b = makeSvc();
  await b.svc.patch({ engine: 'deepseek', apiKeys: { deepseek: 'sk-d' } });
  const calls2 = fakeApi((c) => (c.body.model === 'deepseek-chat' ? { status: 422, body: { error: { message: 'Invalid Parameters' } } } : reply('Hello')));
  try {
    assert.equal((await b.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' })).text, 'Hello');
    assert.equal(calls2[1].body.model, 'deepseek-flash');
  } finally {
    S.setFetch(null);
  }
  // 旧名字没被关，只是这条内容被服务商拦了：新名字试了也一样 → 报原来的错，之后照旧用旧名字
  const c = makeSvc();
  await c.svc.patch({ engine: 'deepseek', apiKeys: { deepseek: 'sk-d' } });
  const calls3 = fakeApi((x) => (/违禁/.test(JSON.stringify(x.body.messages)) ? apiErr(400, 'Content Exists Risk') : reply('Hello')));
  try {
    await assert.rejects(() => c.svc.translate({ text: '违禁内容', mode: 'send', targetLang: 'English' }), /Content Exists Risk/);
    await c.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' });
    assert.equal(calls3[calls3.length - 1].body.model, 'deepseek-chat');
  } finally {
    S.setFetch(null);
  }
});

test('DeepSeek 悄悄把旧名字改成“先思考再回答”：发现后自动明确关掉思考', async () => {
  const { svc } = makeSvc();
  await svc.patch({ engine: 'deepseek', apiKeys: { deepseek: 'sk-d' } });
  const calls = fakeApi((c) => {
    const off = c.body.thinking && c.body.thinking.type === 'disabled';
    if (off) return reply('Hello');
    // 思考模式：思考内容放在 reasoning_content；上限不够时 content 是空的
    return c.body.max_tokens < 8000 ? reply('', { finish: 'length', message: { reasoning_content: 'Let me think…' }, usage: { completion_tokens_details: { reasoning_tokens: 2048 } } }) : reply('Hello', { message: { reasoning_content: 'thinking' } });
  });
  try {
    assert.equal((await svc.translate({ text: '你好', mode: 'send', targetLang: 'English' })).text, 'Hello');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].body.thinking, { type: 'disabled' });
    await svc.translate({ text: '谢谢', mode: 'send', targetLang: 'English' });
    assert.deepEqual(calls[2].body.thinking, { type: 'disabled' });
    assert.equal(calls.length, 3);
  } finally {
    S.setFetch(null);
  }
  // 好几条同时发出去、一起撞上这件事：每一条都能翻出来（不会只有第一条成功，其余的报“没有返回内容”）
  // （OpenAI 的 Key 是坏的，DeepSeek 是备用引擎——这种时候发送方向对 DeepSeek 没有“等一会儿再试”的机会）
  const b = makeSvc();
  await b.svc.patch({ engine: 'openai', apiKeys: { openai: 'sk-bad', deepseek: 'sk-d' } });
  const calls2 = fakeApi(async (c) => {
    if (c.host === OPENAI) return apiErr(401, 'Incorrect API key provided', null, 'invalid_api_key');
    await new Promise((r) => setTimeout(r, 20)); // 让几条请求真的交叠在一起
    const off = c.body.thinking && c.body.thinking.type === 'disabled';
    if (off) return reply('Hello');
    return c.body.max_tokens < 8000 ? reply('', { finish: 'length', message: { reasoning_content: 'Let me think…' } }) : reply('Hello', { message: { reasoning_content: 'thinking' } });
  });
  try {
    const out = await Promise.all(['一', '二', '三', '四', '五', '六'].map((t) => b.svc.translate({ text: '你好' + t, mode: 'send', targetLang: 'English' })));
    assert.ok(out.every((r) => r.text === 'Hello'));
    assert.equal(calls2.filter((c) => c.host === DEEPSEEK).length, 12); // 每条两次：第一次撞上，第二次用新写法
  } finally {
    S.setFetch(null);
  }
});

test('自己填了大一档的 gpt-6.1-terra、这个账号用不了：自动换成便宜一档的，提示用户，并记住；保存设置后重新试', async () => {
  const { svc, logs } = makeSvc();
  await svc.patch({ engine: 'openai', model: 'gpt-6.1-terra', apiKeys: { openai: 'sk-o' } });
  let allowed = ['gpt-6-luna'];
  const calls = fakeApi((c) => openaiRules(c, { models: allowed }) || reply('Hello'));
  try {
    const r = await svc.translate({ text: '你好', mode: 'send', targetLang: 'English' });
    assert.equal(r.text, 'Hello');
    assert.deepEqual(calls.map((c) => c.body.model), ['gpt-6.1-terra', 'gpt-6-luna']);
    assert.equal(r.notice.id, 'swap:openai');
    assert.match(r.notice.text, /gpt-6\.1-terra.*gpt-6-luna/);
    await svc.translate({ text: '谢谢', mode: 'send', targetLang: 'English' });
    assert.equal(calls.length, 3);
    assert.equal(calls[2].body.model, 'gpt-6-luna');
    assert.ok(logs.some((l) => l.ev === 'model-swap' && l.to === 'gpt-6-luna'));
    // “测试连接”每次都从头试，并说清楚实际用的是哪个
    const t = await svc.settingsHandlers['st:test']({});
    assert.match(t, /模型：gpt-6-luna/);
    assert.match(t, /gpt-6\.1-terra 用不了/);
    // 账号开通权限后，保存一次设置就重新用自己填的那个模型
    allowed = ['gpt-6.1-terra', 'gpt-6-luna'];
    await svc.settingsHandlers['st:set']({ engine: 'openai', model: 'gpt-6.1-terra', apiKeys: { openai: 'sk-o' } });
    const r3 = await svc.translate({ text: '再见', mode: 'send', targetLang: 'English' });
    assert.equal(calls[calls.length - 1].body.model, 'gpt-6.1-terra');
    assert.equal(r3.notice, null);
  } finally {
    S.setFetch(null);
  }
  // 不会偷偷换成更贵的：最便宜的那个（现在的默认，或者自己填的）没了就报错，不去试 terra
  for (const model of ['', 'gpt-6-luna']) {
    const b = makeSvc();
    await b.svc.patch({ engine: 'openai', model, apiKeys: { openai: 'sk-o' } });
    const calls2 = fakeApi((c) => openaiRules(c, { models: ['gpt-6.1-terra'] }) || reply('Hello'));
    try {
      await assert.rejects(() => b.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' }), /gpt-6-luna/);
      assert.deepEqual(calls2.map((c) => c.body.model), ['gpt-6-luna'], JSON.stringify(model));
    } finally {
      S.setFetch(null);
    }
  }
});

test('升级：原来用默认 DeepSeek 的电脑自动改成 OpenAI（只改一次）；没填 OpenAI 的 Key 时照旧用 DeepSeek 翻译，并提示去填', async () => {
  // 0.9.10 留下的设置：引擎 deepseek，只有 DeepSeek 的 Key
  const { svc, store, logs } = makeSvc({ engine: 'deepseek', apiKeys: { deepseek: 'sk-d', stt_groq: 'gsk' }, model: '', myLang: 'Simplified Chinese' });
  const calls = fakeApi((c) => {
    if (c.host === OPENAI) return openaiRules(c) || reply('Hello from OpenAI');
    assert.equal(c.auth, 'Bearer sk-d');
    return reply('Hello from DeepSeek');
  });
  try {
    const s = await svc.load();
    assert.equal(s.engine, 'openai');
    assert.equal(store.settings.engine, 'openai'); // 已经存盘
    assert.equal(store.settings.engineV2, true);
    const view = await svc.publicView();
    assert.equal(view.hasKey, true); // 页面不会弹“还没有配置 API Key”
    const r = await svc.translate({ text: '你好', mode: 'send', targetLang: 'English' });
    assert.equal(r.text, 'Hello from DeepSeek');
    assert.equal(calls.length, 1); // 没有 Key 的 OpenAI 根本不去连
    assert.equal(calls[0].host, DEEPSEEK);
    assert.deepEqual(Object.keys(calls[0].body), ['model', 'messages', 'temperature', 'max_tokens', 'stream']); // DeepSeek 的请求和 0.9.10 一样
    assert.equal(r.notice.id, 'nokey:openai');
    assert.equal(r.notice.settings, true);
    assert.match(r.notice.text, /OpenAI.*DeepSeek/);
    assert.ok(logs.some((l) => l.ev === 'backup' && l.err === 'nokey'));
    // 粘贴 OpenAI 的 Key 并保存 → 马上改用 OpenAI
    await svc.settingsHandlers['st:set']({ engine: 'openai', apiKeys: { openai: 'sk-o' } });
    const r2 = await svc.translate({ text: '谢谢', mode: 'send', targetLang: 'English' });
    assert.equal(r2.text, 'Hello from OpenAI');
    assert.equal(r2.notice, null);
    // 员工自己又选回 DeepSeek：尊重他的选择，重启也不会再被改回去
    await svc.settingsHandlers['st:set']({ engine: 'deepseek' });
    const again = S.createService({ storage: { loadJSON: async (n, f) => (n in store ? store[n] : f), saveJSON: async (n, v) => (store[n] = v) } });
    assert.equal((await again.load()).engine, 'deepseek');
  } finally {
    S.setFetch(null);
  }
  // 特意改过模型名的（比如在试 DeepSeek 的另一个型号）：不动
  const b = makeSvc({ engine: 'deepseek', model: 'deepseek-v4-pro', apiKeys: { deepseek: 'sk-d' } });
  assert.equal((await b.svc.load()).engine, 'deepseek');
  assert.equal((await b.svc.load()).model, 'deepseek-v4-pro');
  // 选了 Gemini / 自定义接口的：不动，也没有“备用引擎”
  const c = makeSvc({ engine: 'gemini', apiKeys: { gemini: 'g', deepseek: 'sk-d' } });
  assert.equal((await c.svc.load()).engine, 'gemini');
  const calls3 = fakeApi(() => apiErr(401, 'API key not valid'));
  try {
    await assert.rejects(() => c.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' }));
    assert.ok(calls3.every((x) => x.host === 'generativelanguage.googleapis.com')); // 没有把内容发给别家
  } finally {
    S.setFetch(null);
  }
  // 很早的版本（只有一个 apiKey 字段，那时默认是 DeepSeek）：Key 仍然归 DeepSeek
  const d = makeSvc({ apiKey: 'old-key' });
  const sd = await d.svc.load();
  assert.equal(sd.apiKeys.deepseek, 'old-key');
  assert.equal(sd.apiKeys.openai, undefined);
});

test('主引擎出错：马上改用备用引擎并提示；连着出错就先歇一会儿（不让每条消息都白等），过后再试；保存设置立刻重试', async () => {
  const { svc, logs } = makeSvc();
  await svc.patch({ apiKeys: { openai: 'sk-o', deepseek: 'sk-d' } });
  let openai = 'nocredit';
  const calls = fakeApi((c) => {
    if (c.host === OPENAI) {
      if (openai === 'nocredit') return apiErr(429, 'You exceeded your current quota, please check your plan and billing details.', null, 'insufficient_quota', 'insufficient_quota');
      if (openai === 'down') throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
      return openaiRules(c) || reply('Hello from OpenAI');
    }
    return reply('Hello from DeepSeek');
  });
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    // 没充值：OpenAI 试一次 → 立刻用 DeepSeek（中间不等）
    const r = await svc.translate({ text: '你好', mode: 'send', targetLang: 'English' });
    assert.equal(r.text, 'Hello from DeepSeek');
    assert.deepEqual(calls.map((c) => c.host), [OPENAI, DEEPSEEK]);
    assert.equal(r.notice.id, 'down:openai:balance');
    assert.match(r.notice.text, /OpenAI 出错了：.*余额不足.*DeepSeek/);
    // 这种一时好不了的错：5 分钟内不再去撞 OpenAI
    const r2 = await svc.translate({ text: '谢谢', mode: 'send', targetLang: 'English' });
    assert.equal(r2.text, 'Hello from DeepSeek');
    assert.equal(calls.length, 3);
    assert.equal(calls[2].host, DEEPSEEK);
    assert.equal(r2.notice.id, 'down:openai:balance'); // 提示里仍然带着原因（页面自己控制多久弹一次）
    assert.match(r2.notice.text, /余额不足/);
    // 充值了：过 5 分钟自动恢复
    openai = 'ok';
    now += 5 * 60000 + 1000;
    const r3 = await svc.translate({ text: '再见', mode: 'send', targetLang: 'English' });
    assert.equal(r3.text, 'Hello from OpenAI');
    assert.equal(r3.notice, null);
    assert.ok(logs.some((l) => l.ev === 'backup' && l.engine === 'openai' && /余额/.test(l.why)));
    assert.ok(logs.some((l) => l.ev === 'recovered' && l.engine === 'openai'));

    // 网络抖了一下：这一条用备用的，下一条还是先试 OpenAI
    openai = 'down';
    let n = calls.length;
    const r4 = await svc.translate({ text: '一', mode: 'send', targetLang: 'English' });
    assert.equal(r4.text, 'Hello from DeepSeek');
    assert.equal(r4.notice.id, 'down:openai:network'); // 原因变了 → 是另一条提示，页面会马上再弹
    assert.deepEqual(calls.slice(n).map((c) => c.host), [OPENAI, DEEPSEEK]);
    assert.ok(logs.some((l) => l.ev === 'backup' && l.err === 'network')); // 日志里也马上再记（不会被上一条“余额不足”挡住）
    n = calls.length;
    await svc.translate({ text: '二', mode: 'send', targetLang: 'English' });
    assert.deepEqual(calls.slice(n).map((c) => c.host), [OPENAI, DEEPSEEK]);
    // 连着两次了：歇 1 分钟，这期间直接用 DeepSeek
    n = calls.length;
    await svc.translate({ text: '三', mode: 'send', targetLang: 'English' });
    assert.deepEqual(calls.slice(n).map((c) => c.host), [DEEPSEEK]);
    // 1 分钟后再试一次，还不行 → 歇 2 分钟
    now += 61000;
    n = calls.length;
    await svc.translate({ text: '四', mode: 'send', targetLang: 'English' });
    assert.deepEqual(calls.slice(n).map((c) => c.host), [OPENAI, DEEPSEEK]);
    now += 61000;
    n = calls.length;
    await svc.translate({ text: '五', mode: 'send', targetLang: 'English' });
    assert.deepEqual(calls.slice(n).map((c) => c.host), [DEEPSEEK]);
    // 用户在设置里点了保存（比如填了 API 代理）：不等了，马上重新试 OpenAI
    openai = 'ok';
    await svc.settingsHandlers['st:set']({ apiProxy: { type: 'system' } });
    n = calls.length;
    const r5 = await svc.translate({ text: '六', mode: 'send', targetLang: 'English' });
    assert.equal(r5.text, 'Hello from OpenAI');
    assert.deepEqual(calls.slice(n).map((c) => c.host), [OPENAI]);
  } finally {
    Date.now = realNow;
    S.setFetch(null);
  }
});

test('备用引擎的译文一样要过检查：夹着中文就严格重试，还不行就不发；两个引擎都不行时说清两边的原因', async () => {
  const { svc } = makeSvc();
  await svc.patch({ apiKeys: { openai: 'sk-o', deepseek: 'sk-d' } });
  let deepseek = (c) => (/NO Chinese characters/.test(c.body.messages[0].content) ? reply('Hello friend') : reply('Hello 朋友'));
  const calls = fakeApi((c) => (c.host === OPENAI ? apiErr(401, 'Incorrect API key provided: sk-o.', null, 'invalid_api_key') : deepseek(c)));
  try {
    const r = await svc.translate({ text: '你好朋友', mode: 'send', targetLang: 'English' });
    assert.equal(r.text, 'Hello friend'); // 第一次译文里有“朋友”两个汉字 → 严格重试后才通过
    assert.ok(calls.filter((c) => c.host === DEEPSEEK).length === 2);
    deepseek = () => reply('还是中文');
    await assert.rejects(() => svc.translate({ text: '这句翻不出来', mode: 'send', targetLang: 'English' }), /已取消发送/);
    // 两个都不行
    deepseek = () => apiErr(402, 'Insufficient Balance');
    await assert.rejects(
      () => svc.translate({ text: '都不行', mode: 'send', targetLang: 'English' }),
      (err) => /OpenAI：.*Key 无效/.test(err.message) && /DeepSeek：.*余额不足/.test(err.message)
    );
  } finally {
    S.setFetch(null);
  }
  // 只填了一个引擎的 Key：和以前一样，出错就是出错（提示不变）
  const b = makeSvc();
  await b.svc.patch({ engine: 'deepseek', apiKeys: { deepseek: 'sk-d' } });
  const calls2 = fakeApi(() => apiErr(402, 'Insufficient Balance'));
  try {
    await assert.rejects(() => b.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' }), /^Error: 账户余额不足（HTTP 402）$/);
    assert.equal(calls2.length, 1);
  } finally {
    S.setFetch(null);
  }
  // 两个 Key 都没有：还是原来的 NO_KEY（页面靠它提示“未配置 API Key”）
  const c = makeSvc();
  await assert.rejects(() => c.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' }), /NO_KEY/);
  assert.equal((await c.svc.publicView()).hasKey, false);
});

test('超预算后特意切到 DeepSeek 的：DeepSeek 出错也不会换回 OpenAI', async () => {
  const { svc, store } = makeSvc();
  await svc.patch({ apiKeys: { openai: 'sk-o', deepseek: 'sk-d' }, monthlyTokenBudget: 10, budgetFallback: true });
  const d = new Date();
  store.usage = { days: { [d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')]: { requests: 1, tokens: 999, chars: 0 } } };
  const svc2 = S.createService({ storage: { loadJSON: async (n, f) => (n in store ? store[n] : f), saveJSON: async (n, v) => (store[n] = v) } });
  const calls = fakeApi((c) => (c.host === DEEPSEEK ? apiErr(402, 'Insufficient Balance') : reply('Hello from OpenAI')));
  try {
    await assert.rejects(() => svc2.translate({ text: '你好', mode: 'send', targetLang: 'English' }), /余额不足/);
    assert.ok(calls.every((c) => c.host === DEEPSEEK));
  } finally {
    S.setFetch(null);
  }
});

test('语音识别：Groq 出错（免费额度用完）自动改用 OpenAI；只填了 OpenAI 的 Key 也能用；gpt-transcribe 不发 language', async () => {
  const wav = new Uint8Array(400).fill(1);
  wav.set([0x52, 0x49, 0x46, 0x46]); // RIFF
  const { svc, logs } = makeSvc();
  await svc.patch({ apiKeys: { openai: 'sk-o', stt_groq: 'gsk' }, myLang: 'Simplified Chinese' });
  let groq = 'quota';
  const calls = fakeApi((c) => {
    if (c.host === GROQ) {
      assert.equal(c.auth, 'Bearer gsk');
      if (groq === 'quota') return { status: 429, body: { error: { message: 'Rate limit reached for model `whisper-large-v3-turbo` in organization `org_1` service tier `on_demand` on seconds of audio per day (ASPD): Limit 28800', type: 'seconds', code: 'rate_limit_exceeded' } } };
      return { body: { text: '你好（Groq）' } };
    }
    if (c.host === OPENAI && /transcriptions$/.test(c.url)) {
      assert.equal(c.auth, 'Bearer sk-o');
      if ('language' in c.body) return apiErr(400, "Unsupported parameter: 'language' is not supported with this model. Use 'languages' instead.", 'language', 'unsupported_parameter');
      return { body: { text: '你好（OpenAI）', languages: ['zh'] } };
    }
    throw new Error('unexpected ' + c.url);
  });
  try {
    assert.equal((await svc.publicView()).hasSttKey, true);
    const r = await svc.transcribe({ audio: wav, mime: 'audio/wav', purpose: 'dictate' });
    assert.equal(r.transcript, '你好（OpenAI）');
    assert.equal(r.notice.id, 'stt-down:groq:rate');
    assert.match(r.notice.text, /Groq.*OpenAI/);
    const oa = calls.filter((c) => c.host === OPENAI);
    assert.equal(oa.length, 1); // 一次就成（没带 language，不用试错）
    assert.equal(oa[0].body.model, 'gpt-transcribe');
    assert.ok(!('language' in oa[0].body));
    assert.equal(oa[0].body.response_format, 'json');
    const gq = calls.filter((c) => c.host === GROQ);
    assert.equal(gq[0].body.model, 'whisper-large-v3-turbo');
    assert.equal(gq[0].body.language, 'zh'); // Groq 的请求和以前一样
    assert.ok(logs.some((l) => l.ev === 'stt-backup' && l.engine === 'groq' && l.to === 'openai'));
    // Groq 恢复后（保存设置 = 立刻重试）又用回便宜的 Groq
    groq = 'ok';
    await svc.settingsHandlers['st:set']({ sttEngine: 'groq' });
    const wav2 = wav.slice();
    wav2[100] = 9; // 换一段音频（同一段有缓存）
    const r2 = await svc.transcribe({ audio: wav2, mime: 'audio/wav', purpose: 'dictate' });
    assert.equal(r2.transcript, '你好（Groq）');
    assert.equal(r2.notice, null);
  } finally {
    S.setFetch(null);
  }
  // 只有 OpenAI 的 Key（没填 Groq）：语音识别直接用 OpenAI，不报“没有填语音识别的 Key”
  const b = makeSvc();
  await b.svc.patch({ apiKeys: { openai: 'sk-o' } });
  const calls2 = fakeApi((c) => ({ body: { text: 'hello' } }));
  try {
    assert.equal((await b.svc.publicView()).hasSttKey, true);
    const r = await b.svc.transcribe({ audio: wav, mime: 'audio/wav', purpose: 'dictate' });
    assert.equal(r.transcript, 'hello');
    assert.equal(r.notice, null);
    assert.equal(calls2.length, 1);
    assert.equal(calls2[0].url, 'https://api.openai.com/v1/audio/transcriptions');
    assert.equal(await b.svc.settingsHandlers['st:test-stt']({ sttEngine: 'openai' }), 'gpt-transcribe');
  } finally {
    S.setFetch(null);
  }
  // 两个 Key 都没有：还是原来的 NO_STT_KEY
  const c = makeSvc();
  await assert.rejects(() => c.svc.transcribe({ audio: wav, mime: 'audio/wav', purpose: 'dictate' }), /NO_STT_KEY/);
  assert.equal((await c.svc.publicView()).hasSttKey, false);
  // 两个都不行：两边的原因都说出来
  const d = makeSvc();
  await d.svc.patch({ sttEngine: 'openai', apiKeys: { openai: 'sk-o', stt_groq: 'gsk' } });
  fakeApi((x) => (x.host === OPENAI ? apiErr(401, 'Incorrect API key provided') : apiErr(401, 'Invalid API Key')));
  try {
    await assert.rejects(() => d.svc.transcribe({ audio: wav, mime: 'audio/wav', purpose: 'dictate' }), (err) => /语音识别：.*Key 无效/.test(err.message) && /备用的 Groq 也不行/.test(err.message));
  } finally {
    S.setFetch(null);
  }
});

test('语音识别的模型被停用：自动换成下一个；接口点名不要某个参数：去掉重发', async () => {
  const wav = new Uint8Array(400).fill(2);
  wav.set([0x52, 0x49, 0x46, 0x46]);
  const { svc, logs } = makeSvc();
  await svc.patch({ apiKeys: { stt_groq: 'gsk' } });
  const calls = fakeApi((c) => {
    if (c.body.model === 'whisper-large-v3-turbo') return { status: 400, body: { error: { message: 'The model `whisper-large-v3-turbo` has been decommissioned and is no longer supported.', type: 'invalid_request_error', code: 'model_decommissioned' } } };
    if ('response_format' in c.body) return apiErr(400, "Invalid value for 'response_format'", 'response_format');
    return { body: { text: 'ok' } };
  });
  try {
    const r = await svc.transcribe({ audio: wav, mime: 'audio/wav', purpose: 'dictate' });
    assert.equal(r.transcript, 'ok');
    assert.deepEqual(calls.map((c) => c.body.model), ['whisper-large-v3-turbo', 'whisper-large-v3', 'whisper-large-v3']);
    assert.ok(!('response_format' in calls[2].body));
    assert.ok(logs.some((l) => l.ev === 'model-swap' && l.engine === 'stt:groq'));
  } finally {
    S.setFetch(null);
  }
});

test('升级当天不会把以前翻过的消息全部重翻：没填 OpenAI 的 Key 时沿用 DeepSeek 的缓存；填上 Key 后才由 OpenAI 重新翻译', async () => {
  const src = 'Where is my order? It has been two weeks.';
  // 0.9.10 存下来的缓存（键里的模型名是 deepseek-chat）和设置
  const store = {
    settings: { engine: 'deepseek', apiKeys: { deepseek: 'sk-d' }, model: '', myLang: 'Simplified Chinese' },
    'translation-cache': { version: 2, entries: [[S.hashKey(['read2', 'Simplified Chinese', 'deepseek-chat', src, '']), { t: '我的订单在哪？已经两周了。', l: 'English' }]] },
  };
  const svc = S.createService({ storage: { loadJSON: async (n, f) => (n in store ? store[n] : f), saveJSON: async (n, v) => (store[n] = v) } });
  const calls = fakeApi((c) => (c.host === OPENAI ? openaiRules(c) || reply('[[LANG: English]]\n我的订单到哪了？都两个星期了。') : reply('[[LANG: English]]\n不该走到这里')));
  try {
    assert.equal((await svc.load()).engine, 'openai');
    const r = await svc.translate({ text: src, mode: 'read' });
    assert.equal(r.text, '我的订单在哪？已经两周了。');
    assert.equal(r.cached, true);
    assert.equal(calls.length, 0); // 一个请求都没发
    // 手动修正的译文也认（存在同一个键下面）
    await svc.pageHandlers['tr:set-translation']({ text: src, translation: '我的订单呢？两周了。' });
    assert.equal((await svc.translate({ text: src, mode: 'read' })).text, '我的订单呢？两周了。');
    assert.equal(calls.length, 0);
    // 填上 OpenAI 的 Key：这条消息再出现时由 OpenAI 重新翻译
    await svc.settingsHandlers['st:set']({ engine: 'openai', apiKeys: { openai: 'sk-o' } });
    const r2 = await svc.translate({ text: src, mode: 'read' });
    assert.equal(r2.text, '我的订单到哪了？都两个星期了。');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].host, OPENAI);
  } finally {
    S.setFetch(null);
  }
});

test('主引擎后面有备用引擎时不等满超时；Key 不对的提示带“去设置”按钮', async () => {
  const seen = [];
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    seen.push(ms);
    return realTimeout.call(AbortSignal, ms);
  };
  try {
    // 两个都有 Key：OpenAI（主）等 10 秒，不行换 DeepSeek（备用）按原来的时间等
    const { svc } = makeSvc();
    await svc.patch({ apiKeys: { openai: 'sk-o', deepseek: 'sk-d' } });
    fakeApi((c) => (c.host === OPENAI ? apiErr(401, 'Incorrect API key provided', null, 'invalid_api_key') : reply('Hello')));
    const r = await svc.translate({ text: '你好', mode: 'send', targetLang: 'English' });
    assert.deepEqual(seen, [10000, 25000]);
    assert.equal(r.notice.id, 'down:openai:auth');
    assert.equal(r.notice.settings, true);
    // OpenAI 在歇着（Key 不对，5 分钟内不再试）：只剩 DeepSeek 在干活，它按原来的时间等，不缩短
    seen.length = 0;
    await svc.translate({ text: '谢谢', mode: 'send', targetLang: 'English' });
    assert.deepEqual(seen, [25000]);
    // 这时候 DeepSeek 也出了错：最后再给 OpenAI 一次机会，同样只等 10 秒
    seen.length = 0;
    fakeApi((c) => (c.host === OPENAI ? openaiRules(c) || reply('Hello from OpenAI') : apiErr(402, 'Insufficient Balance')));
    const r3 = await svc.translate({ text: '再见', mode: 'send', targetLang: 'English' });
    assert.equal(r3.text, 'Hello from OpenAI');
    assert.deepEqual(seen, [25000, 10000]);
    // 接收方向原来是 30 秒 → 主引擎 12 秒
    seen.length = 0;
    await svc.settingsHandlers['st:set']({ engine: 'openai' });
    fakeApi((c) => (c.host === OPENAI ? openaiRules(c) || reply('[[LANG: English]]\n你好') : reply('x')));
    await svc.translate({ text: 'Hello there', mode: 'read' });
    assert.deepEqual(seen, [12000]);
    // 只有一个引擎有 Key：和以前完全一样
    seen.length = 0;
    const b = makeSvc();
    await b.svc.patch({ engine: 'deepseek', apiKeys: { deepseek: 'sk-d' } });
    fakeApi(() => reply('Hello'));
    await b.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' });
    assert.deepEqual(seen, [25000]);
  } finally {
    AbortSignal.timeout = realTimeout;
    S.setFetch(null);
  }
});

test('识图：主引擎（OpenAI）还没填 Key 时，提示要填哪个 Key，而不是含糊地报“没有 Key”', async () => {
  const { svc } = makeSvc({ engine: 'deepseek', apiKeys: { deepseek: 'sk-d' }, model: '' });
  let v = await svc.publicView();
  assert.equal(v.engine, 'openai');
  assert.equal(v.hasKey, true);
  assert.equal(v.canVision, false);
  await assert.rejects(() => svc.translateImage({ image: new Uint8Array(200).fill(7) }), /识图需要 OpenAI 或 Gemini 的 Key/);
  await svc.patch({ apiKeys: { openai: 'sk-o' } });
  v = await svc.publicView();
  assert.equal(v.canVision, true);
  assert.equal(v.visionEngine, 'openai');
  const calls = fakeApi((c) => openaiRules(c) || reply('图里的字'));
  try {
    const r = await svc.translateImage({ image: new Uint8Array(200).fill(7), mime: 'image/png' });
    assert.equal(r.text, '图里的字');
    assert.equal(calls[0].body.model, 'gpt-6-luna'); // 看图翻译和文字翻译用同一个型号（默认 gpt-6-luna，它能看图）
    assert.equal(calls[0].body.max_completion_tokens, 3000);
    assert.ok(!('temperature' in calls[0].body));
    assert.equal(calls[0].body.messages[1].content[1].type, 'image_url');
  } finally {
    S.setFetch(null);
  }
});

test('升级时保存设置不会弄丢 Key：加密的 Key 正常解开 → 原样保留；这次没解开（系统加密出了岔子）→ 不动设置文件', async () => {
  const enc = (t) => 'ENC(' + t + ')';
  const dec = (t) => {
    const m = /^ENC\((.*)\)$/.exec(t);
    if (!m) throw new Error('bad blob');
    return m[1];
  };
  const old = () => ({ engine: 'deepseek', model: '', apiKeysEnc: { deepseek: enc('sk-d'), stt_groq: enc('gsk') }, myLang: 'Simplified Chinese' });
  // 正常：解得开 → 引擎改成 OpenAI 并存盘，两个 Key 都还在（仍然是加密保存，文件里没有明文）
  let store = { settings: old() };
  let saves = 0;
  let svc = S.createService({ storage: { loadJSON: async (n, f) => (n in store ? store[n] : f), saveJSON: async (n, v) => (saves++, (store[n] = v)), encrypt: enc, decrypt: dec } });
  let s = await svc.load();
  assert.equal(s.engine, 'openai');
  assert.deepEqual(s.apiKeys, { deepseek: 'sk-d', stt_groq: 'gsk' });
  assert.equal(saves, 1);
  assert.deepEqual(store.settings.apiKeysEnc, { deepseek: enc('sk-d'), stt_groq: enc('gsk') });
  assert.equal(store.settings.apiKeys, undefined);
  assert.equal(store.settings.engineV2, true);
  // 系统加密这次用不了（没有解密函数）：设置文件原封不动
  store = { settings: old() };
  saves = 0;
  svc = S.createService({ storage: { loadJSON: async (n, f) => (n in store ? store[n] : f), saveJSON: async (n, v) => (saves++, (store[n] = v)) } });
  s = await svc.load();
  assert.equal(saves, 0);
  assert.deepEqual(store.settings, old());
  // 其中一个 Key 解不开（解密函数报错）：同样不动文件
  store = { settings: { ...old(), apiKeysEnc: { deepseek: enc('sk-d'), stt_groq: 'garbage' } } };
  saves = 0;
  svc = S.createService({ storage: { loadJSON: async (n, f) => (n in store ? store[n] : f), saveJSON: async (n, v) => (saves++, (store[n] = v)), encrypt: enc, decrypt: dec } });
  s = await svc.load();
  assert.equal(s.apiKeys.deepseek, 'sk-d'); // 解得开的那个照常能用
  assert.equal(saves, 0);
  assert.equal(store.settings.apiKeysEnc.stt_groq, 'garbage');
  // 设置文件这一下没读出来（读到的是空的）：按默认值先用着，但绝不往盘上写——不然就把原来的设置盖掉了
  store = {};
  saves = 0;
  svc = S.createService({ storage: { loadJSON: async (n, f) => f, saveJSON: async (n, v) => (saves++, (store[n] = v)), encrypt: enc, decrypt: dec } });
  s = await svc.load();
  assert.equal(s.engine, 'openai');
  assert.equal(saves, 0);
  await svc.publicView();
  assert.equal(saves, 0);
  // 以后每次启动都是这样（没有存过“已经改过”的标记，所以每次在内存里再改一次，结果一样）
  store = { settings: { ...old(), apiKeysEnc: { deepseek: enc('sk-d'), stt_groq: 'garbage' } } };
  const again = S.createService({ storage: { loadJSON: async (n, f) => (n in store ? store[n] : f), saveJSON: async (n, v) => (saves++, (store[n] = v)), encrypt: enc, decrypt: dec } });
  assert.equal((await again.load()).engine, 'openai');
  assert.equal(saves, 0);
});
