'use strict';
// 0.9.15：OpenAI 的默认翻译型号从 gpt-6.1-terra 换成 gpt-6-luna（便宜约 10 倍）
// 最要紧的几条：
//   · 没自己填型号的电脑，升级后新翻的消息用 gpt-6-luna；自己填了型号的不受影响
//   · 换默认型号不等于把以前的译文作废：以前翻过的消息、自己发出去的原话、手动修正过的译文、常用的句子，升级后照样用，不重新花钱
//   · 护栏照旧：缓存里不合格的译文（夹着中文）不会因为“找旧缓存”被拿出来发
//   · gpt-6-luna 用不了时，不会偷偷换成贵 10 倍的型号
const test = require('node:test');
const assert = require('node:assert');
const S = require('../core/service');

const LUNA = 'gpt-6-luna';
const TERRA = 'gpt-6.1-terra';

function makeSvc(store) {
  const st = store || {};
  const logs = [];
  const storage = { loadJSON: async (n, f) => (n in st ? st[n] : f), saveJSON: async (n, v) => (st[n] = v) };
  return { svc: S.createService({ storage, log: (e) => logs.push(e) }), store: st, logs };
}
// 假接口：记下每次请求；handler(call) 返回要回的话（字符串），或 { status, body }
function fakeApi(handler) {
  const calls = [];
  S.setFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    const call = { url, host: new URL(url).hostname, body, model: body.model, sys: body.messages[0].role === 'system' ? body.messages[0].content : '', user: body.messages[body.messages.length - 1].content };
    calls.push(call);
    const r = await handler(call);
    const out = typeof r === 'string' ? { status: 200, body: { choices: [{ message: { role: 'assistant', content: r }, finish_reason: 'stop' }], usage: { total_tokens: 7 } } } : r;
    const text = JSON.stringify(out.body);
    return { ok: out.status >= 200 && out.status < 300, status: out.status, text: async () => text, json: async () => JSON.parse(text) };
  });
  return calls;
}
const notFound = (model) => ({ status: 404, body: { error: { message: 'The model `' + model + '` does not exist or you do not have access to it.', type: 'invalid_request_error', param: null, code: 'model_not_found' } } });
const isSend = (c) => /Translate faithfully/i.test(c.sys);
// 0.9.14 及以前的缓存键（原样抄在这里：换了默认型号以后，这些键里的型号名还是当时的 gpt-6.1-terra）
const oldRead = (model, src) => S.hashKey(['read2', 'Simplified Chinese', model, src, '']);
const oldSend = (model, src, target, tag) => S.hashKey(['send', target || 'English', tag || 'casual', model, src, '']);

test('默认型号：OpenAI 留空 = gpt-6-luna；别家的默认没动；自动换型号的顺序没动', () => {
  assert.equal(S.ENGINE_PRESETS.openai.model, LUNA);
  assert.equal(S.ENGINE_PRESETS.deepseek.model, 'deepseek-chat');
  assert.equal(S.ENGINE_PRESETS.gemini.model, 'gemini-2.5-flash');
  assert.equal(S.ENGINE_PRESETS.custom.model, '');
  // 只往便宜的方向换：terra 用不了 → luna；luna 后面没有了（不会换成更贵的）
  assert.deepEqual(S.MODEL_CHAIN.openai, [TERRA, LUNA]);
  assert.equal(S.MODEL_CHAIN.openai.indexOf(S.ENGINE_PRESETS.openai.model), S.MODEL_CHAIN.openai.length - 1);
  assert.deepEqual(S.MODEL_CHAIN.deepseek, ['deepseek-chat', 'deepseek-flash']);
  // gpt-6-luna 按 GPT-6 系列的写法发请求：关掉思考、不发温度、用 max_completion_tokens（官方文档：luna 支持 reasoning_effort: none）
  const q = S.quirksFor({ engine: 'openai', model: LUNA });
  assert.deepEqual(q, { family: 'reasoning', tokenParam: 'max_completion_tokens', temperature: false, effort: 'none' });
  const body = S.chatBody({ engine: 'openai', model: LUNA }, { system: 'S', prompt: 'P' }, q);
  assert.deepEqual(Object.keys(body), ['model', 'messages', 'max_completion_tokens', 'reasoning_effort', 'stream']);
  assert.equal(body.model, LUNA);
  assert.equal(body.reasoning_effort, 'none');
  // 以前的默认型号记着，用来找旧缓存
  assert.deepEqual(S.FORMER_DEFAULT_MODELS, { openai: [TERRA] });
});

test('查缓存时用哪些型号名：用默认型号的，先看现在的、再看以前的默认；自己填了别的型号的只看自己的', () => {
  assert.deepEqual(S.cacheModels({ engine: 'openai', model: LUNA }), [LUNA, TERRA]);
  assert.deepEqual(S.cacheModels({ engine: 'openai', model: TERRA }), [TERRA]);
  assert.deepEqual(S.cacheModels({ engine: 'openai', model: 'gpt-6.2-sol' }), ['gpt-6.2-sol']);
  assert.deepEqual(S.cacheModels({ engine: 'deepseek', model: 'deepseek-chat' }), ['deepseek-chat']);
  assert.deepEqual(S.cacheModels({ engine: 'gemini', model: 'gemini-2.5-flash' }), ['gemini-2.5-flash']);
  // 自定义接口：哪怕型号名字碰巧一样，也不去翻 OpenAI 的旧缓存
  assert.deepEqual(S.cacheModels({ engine: 'custom', model: LUNA }), [LUNA]);
  assert.deepEqual(S.cacheModels({ engine: 'custom', model: '' }), ['']);
  assert.deepEqual(S.cacheModels({ engine: 'nope', model: 'x' }), ['x']);
  // 列表里不会有重复、现在的型号永远排第一
  for (const e of Object.keys(S.ENGINE_PRESETS)) {
    const m = S.cacheModels({ engine: e, model: S.ENGINE_PRESETS[e].model });
    assert.equal(m[0], S.ENGINE_PRESETS[e].model);
    assert.equal(new Set(m).size, m.length);
  }
});

test('没填型号的电脑：文字翻译、测试连接、看图翻译、聊天助手都用 gpt-6-luna；设置页空着的那一栏灰字也是它', async () => {
  const { svc } = makeSvc();
  await svc.patch({ engine: 'openai', engineV2: true, apiKeys: { openai: 'sk-o' } });
  assert.equal(svc.apiConfig(await svc.load()).model, LUNA);
  const calls = fakeApi((c) => (isSend(c) ? 'Hello' : /image/.test(c.sys) ? '图里的字' : /Reply with the single word/.test(c.user) ? 'OK' : '[[LANG: English]]\n你好'));
  try {
    assert.equal((await svc.translate({ text: '你好', mode: 'send', targetLang: 'English' })).text, 'Hello');
    assert.equal((await svc.translate({ text: 'Hello there my friend', mode: 'read' })).text, '你好');
    assert.equal((await svc.translateImage({ image: new Uint8Array(300).fill(9), mime: 'image/png' })).text, '图里的字');
    await svc.callLLM({ prompt: 'Reply with the single word OK' });
    const t = await svc.settingsHandlers['st:test']({});
    assert.match(t, /模型：gpt-6-luna/);
    assert.ok(calls.length >= 5);
    assert.ok(calls.every((c) => c.host === 'api.openai.com' && c.model === LUNA && c.body.reasoning_effort === 'none' && !('temperature' in c.body) && !('max_tokens' in c.body)), JSON.stringify(calls.map((c) => c.model)));
    const got = await svc.settingsHandlers['st:get']();
    assert.equal(got.engines.openai.model, LUNA);
    assert.equal(got.settings.model, ''); // 没有往设置里写任何型号：以后默认再变，照样跟着走
  } finally {
    S.setFetch(null);
  }
});

test('自己填了型号的电脑不受影响：填的是 gpt-6.1-terra 就一直用它；清空以后才回到默认', async () => {
  const { svc } = makeSvc();
  await svc.patch({ engine: 'openai', engineV2: true, model: TERRA, apiKeys: { openai: 'sk-o' } });
  const calls = fakeApi((c) => (isSend(c) ? 'Hello' : '[[LANG: English]]\n你好'));
  try {
    await svc.translate({ text: '你好', mode: 'send', targetLang: 'English' });
    await svc.translate({ text: 'Hello there my friend', mode: 'read' });
    assert.deepEqual(calls.map((c) => c.model), [TERRA, TERRA]);
    assert.match(await svc.settingsHandlers['st:test']({}), /模型：gpt-6\.1-terra/);
    // 在设置页把那一栏清空再保存：回到默认 = gpt-6-luna
    await svc.settingsHandlers['st:set']({ engine: 'openai', model: '', apiKeys: { openai: 'sk-o' } });
    const n = calls.length;
    await svc.translate({ text: '谢谢', mode: 'send', targetLang: 'English' });
    assert.equal(calls[n].model, LUNA);
    // 引擎选的是 DeepSeek 时，填的型号只对 DeepSeek 生效；OpenAI 当备用时用的是它自己的默认
    await svc.settingsHandlers['st:set']({ engine: 'deepseek', model: 'deepseek-flash', apiKeys: { openai: 'sk-o' } });
    assert.equal(svc.apiConfig(await svc.load()).model, 'deepseek-flash');
    assert.equal(svc.apiConfig(await svc.load(), 'openai').model, LUNA);
  } finally {
    S.setFetch(null);
  }
});

test('升级后以前的译文照样用：看过的消息不重翻、自己发的话还是显示原话、手动修正还在、发过的句子不重新花钱', async () => {
  // 0.9.14 留下来的缓存（默认型号那时是 gpt-6.1-terra，键是当时的写法）
  const entries = [
    [oldRead(TERRA, 'How much is the shipping to Dubai?'), { t: '运到迪拜的运费多少？', l: 'English' }],
    [oldRead(TERRA, 'We will ship it tomorrow.'), { t: '我们明天发货。', l: null }], // 自己发出去的那句 → 自己写的原话
    [oldRead(TERRA, 'Is it original?'), { t: '是正品吗？（我改过的）', l: null, manual: true }], // 手动修正过的
    [oldRead(TERRA, 'ok'), 'ok 的旧式缓存'], // 更早的版本存的是纯字符串
    [oldSend(TERRA, '我们明天发货。', 'English', 'casual|g:female>-'), 'We will ship it tomorrow.'], // 这台电脑设置里填了“我是：女”，键里带着
    [oldSend(TERRA, '您好，请问有什么可以帮您？', 'English', 'warm:2|g:female>male'), 'Hello, how can I help you?'],
  ];
  const { svc, store } = makeSvc({ 'translation-cache': { version: 2, entries }, settings: { engine: 'openai', engineV2: true, apiKeys: { openai: 'sk-o' }, myGender: 'female' } });
  const calls = fakeApi((c) => (isSend(c) ? 'Brand new by luna' : '[[LANG: English]]\nluna 新翻的'));
  try {
    assert.equal(svc.apiConfig(await svc.load()).model, LUNA);
    // 读：四种旧记录都直接用
    let r = await svc.translate({ text: 'How much is the shipping to Dubai?', mode: 'read' });
    assert.deepEqual([r.text, r.lang, r.cached], ['运到迪拜的运费多少？', 'English', true]);
    r = await svc.translate({ text: 'We will ship it tomorrow.', mode: 'read' });
    assert.deepEqual([r.text, r.cached], ['我们明天发货。', true]);
    r = await svc.translate({ text: 'Is it original?', mode: 'read' });
    assert.deepEqual([r.text, r.cached], ['是正品吗？（我改过的）', true]);
    r = await svc.translate({ text: 'ok', mode: 'read' });
    assert.deepEqual([r.text, r.cached], ['ok 的旧式缓存', true]);
    // 发：以前发过的句子（包括带风格 / 性别的）直接用
    assert.equal((await svc.translate({ text: '我们明天发货。', mode: 'send', targetLang: 'English' })).text, 'We will ship it tomorrow.');
    assert.equal((await svc.translate({ text: '您好，请问有什么可以帮您？', mode: 'send', targetLang: 'English', tone: 'warm', theirGender: 'male' })).text, 'Hello, how can I help you?');
    assert.equal(calls.length, 0, '一次接口都没调');
    // 没翻过的：用 gpt-6-luna 翻，记在 luna 名下
    r = await svc.translate({ text: 'Do you have it in blue?', mode: 'read' });
    assert.equal(r.text, 'luna 新翻的');
    assert.equal((await svc.translate({ text: '有蓝色的', mode: 'send', targetLang: 'English' })).text, 'Brand new by luna');
    assert.deepEqual(calls.map((c) => c.model), [LUNA, LUNA]);
    await svc.flush();
    const keys = new Set(store['translation-cache'].entries.map((e) => e[0]));
    assert.ok(keys.has(oldRead(LUNA, 'Do you have it in blue?')) && keys.has(oldSend(LUNA, '有蓝色的', 'English', 'casual|g:female>-')));
    assert.ok(!keys.has(oldRead(TERRA, 'Do you have it in blue?')) && !keys.has(oldSend(TERRA, '有蓝色的', 'English', 'casual|g:female>-')));
    // 旧记录一条没丢
    for (const [k] of entries) assert.ok(keys.has(k));
    // 再看一遍：都还是缓存
    const n = calls.length;
    assert.equal((await svc.translate({ text: 'Do you have it in blue?', mode: 'read' })).cached, true);
    assert.equal((await svc.translate({ text: 'How much is the shipping to Dubai?', mode: 'read' })).cached, true);
    assert.equal(calls.length, n);
  } finally {
    S.setFetch(null);
  }
});

test('新的盖过旧的：点“换一种”重翻、手动修正，之后显示的都是新的，不会又变回旧型号的译文', async () => {
  const entries = [
    [oldRead(TERRA, 'Can you give me a discount?'), { t: '旧：能打折吗', l: 'English' }],
    [oldRead(TERRA, 'Send me the catalog please'), { t: '旧：把目录发我', l: 'English' }],
    [oldSend(TERRA, '可以便宜一点'), 'OLD cheaper'],
  ];
  const { svc } = makeSvc({ 'translation-cache': { version: 2, entries }, settings: { engine: 'openai', engineV2: true, apiKeys: { openai: 'sk-o' } } });
  const calls = fakeApi((c) => (isSend(c) ? 'NEW cheaper' : '[[LANG: English]]\n新：可以给个折扣吗'));
  try {
    assert.equal((await svc.translate({ text: 'Can you give me a discount?', mode: 'read' })).text, '旧：能打折吗');
    // 点“不准 → 换一种”：不看缓存，用 luna 重翻
    const again = await svc.translate({ text: 'Can you give me a discount?', mode: 'read', force: true });
    assert.equal(again.text, '新：可以给个折扣吗');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, LUNA);
    assert.equal((await svc.translate({ text: 'Can you give me a discount?', mode: 'read' })).text, '新：可以给个折扣吗');
    assert.equal(calls.length, 1);
    // 手动修正
    assert.equal(await svc.pageHandlers['tr:set-translation']({ text: 'Send me the catalog please', translation: '我改的：请把产品目录发给我' }), true);
    assert.equal((await svc.translate({ text: 'Send me the catalog please', mode: 'read' })).text, '我改的：请把产品目录发给我');
    // 发送方向点“换一种”
    assert.equal((await svc.translate({ text: '可以便宜一点', mode: 'send', targetLang: 'English' })).text, 'OLD cheaper');
    assert.equal((await svc.translate({ text: '可以便宜一点', mode: 'send', targetLang: 'English', force: true })).text, 'NEW cheaper');
    assert.equal((await svc.translate({ text: '可以便宜一点', mode: 'send', targetLang: 'English' })).text, 'NEW cheaper');
    assert.equal(calls.length, 2);
  } finally {
    S.setFetch(null);
  }
});

test('护栏照旧：旧缓存里不合格的译文（夹着中文 / 空的）不会被拿出来发，重新翻；重新翻的还不合格就不发', async () => {
  const entries = [
    [oldSend(TERRA, '价格是 120 美元'), 'The price is 120 美元'],
    [oldSend(TERRA, '明天发货'), ''],
    [oldSend(LUNA, '后天到'), '后天 arrive'], // 现在型号名下的不合格，旧型号名下的合格 → 用合格的那个
    [oldSend(TERRA, '后天到'), 'It arrives the day after tomorrow'],
    [oldSend(TERRA, '这句一直翻不好'), '还是 Chinese'],
  ];
  const { svc } = makeSvc({ 'translation-cache': { version: 2, entries }, settings: { engine: 'openai', engineV2: true, apiKeys: { openai: 'sk-o' } } });
  let replyWith = 'The price is 120 dollars';
  const calls = fakeApi(() => replyWith);
  try {
    assert.equal((await svc.translate({ text: '价格是 120 美元', mode: 'send', targetLang: 'English' })).text, 'The price is 120 dollars');
    assert.equal(calls.length, 1);
    replyWith = 'Ships tomorrow';
    assert.equal((await svc.translate({ text: '明天发货', mode: 'send', targetLang: 'English' })).text, 'Ships tomorrow');
    assert.equal(calls.length, 2);
    assert.equal((await svc.translate({ text: '后天到', mode: 'send', targetLang: 'English' })).text, 'It arrives the day after tomorrow');
    assert.equal(calls.length, 2);
    replyWith = '还是翻不出来';
    await assert.rejects(() => svc.translate({ text: '这句一直翻不好', mode: 'send', targetLang: 'English' }), /已取消发送/);
    assert.ok(calls.every((c) => c.model === LUNA));
  } finally {
    S.setFetch(null);
  }
});

test('自己填了 gpt-6.1-terra 的电脑：只认 terra 名下的译文，不拿 luna 的顶替（它要看的就是 terra 翻的）', async () => {
  const entries = [
    [oldRead(LUNA, 'What is the MOQ?'), { t: 'luna 翻的：起订量多少', l: 'English' }],
    [oldRead(TERRA, 'Any warranty?'), { t: 'terra 翻的：有保修吗', l: 'English' }],
    [oldSend(LUNA, '起订量 100 件'), 'luna: MOQ 100'],
  ];
  const { svc } = makeSvc({ 'translation-cache': { version: 2, entries }, settings: { engine: 'openai', engineV2: true, model: TERRA, apiKeys: { openai: 'sk-o' } } });
  const calls = fakeApi((c) => (isSend(c) ? 'terra: MOQ is 100 pcs' : '[[LANG: English]]\nterra 新翻的：起订量是多少'));
  try {
    assert.equal((await svc.translate({ text: 'Any warranty?', mode: 'read' })).text, 'terra 翻的：有保修吗');
    assert.equal(calls.length, 0);
    assert.equal((await svc.translate({ text: 'What is the MOQ?', mode: 'read' })).text, 'terra 新翻的：起订量是多少');
    assert.equal((await svc.translate({ text: '起订量 100 件', mode: 'send', targetLang: 'English' })).text, 'terra: MOQ is 100 pcs');
    assert.deepEqual(calls.map((c) => c.model), [TERRA, TERRA]);
  } finally {
    S.setFetch(null);
  }
});

test('在 0.9.14 里已经自己填过 gpt-6-luna 的电脑（比如老板试用的那台）：luna 名下的照旧用，没有的再看 terra 的', async () => {
  const entries = [
    [oldRead(TERRA, 'Hello, are you there?'), { t: 'terra：你好，在吗', l: 'English' }],
    [oldRead(LUNA, 'Hello, are you there?'), { t: 'luna：你好，在吗？', l: 'English' }],
    [oldRead(TERRA, 'Price list please'), { t: 'terra：请发价格表', l: 'English' }],
  ];
  const { svc } = makeSvc({ 'translation-cache': { version: 2, entries }, settings: { engine: 'openai', engineV2: true, model: LUNA, apiKeys: { openai: 'sk-o' } } });
  const calls = fakeApi(() => '[[LANG: English]]\n不该调到这里');
  try {
    assert.equal((await svc.translate({ text: 'Hello, are you there?', mode: 'read' })).text, 'luna：你好，在吗？');
    assert.equal((await svc.translate({ text: 'Price list please', mode: 'read' })).text, 'terra：请发价格表');
    assert.equal(calls.length, 0);
  } finally {
    S.setFetch(null);
  }
});

test('看图翻译：以前翻过的图升级后不重翻；新的图用 gpt-6-luna', async () => {
  const st = {};
  const img1 = new Uint8Array(400).fill(5);
  const img2 = new Uint8Array(400).fill(6);
  // 先在“填了 terra”的状态下翻一张图（= 0.9.14 默认时存下的记录，键里的型号名是 gpt-6.1-terra）
  const a = makeSvc(st);
  await a.svc.patch({ engine: 'openai', engineV2: true, model: TERRA, apiKeys: { openai: 'sk-o' } });
  let calls = fakeApi(() => '报价单：单价 12 美元');
  try {
    assert.equal((await a.svc.translateImage({ image: img1, mime: 'image/png' })).text, '报价单：单价 12 美元');
    assert.equal(calls[0].model, TERRA);
    await a.svc.flush();
  } finally {
    S.setFetch(null);
  }
  // 升级后（型号留空 = 默认 luna）
  st.settings = { ...st.settings, model: '' };
  const b = makeSvc(st);
  calls = fakeApi(() => 'luna 看的图');
  try {
    const r = await b.svc.translateImage({ image: img1, mime: 'image/png' });
    assert.deepEqual([r.text, r.cached], ['报价单：单价 12 美元', true]);
    assert.equal(calls.length, 0);
    assert.equal((await b.svc.translateImage({ image: img2, mime: 'image/png' })).text, 'luna 看的图');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, LUNA);
    assert.equal(calls[0].body.messages[1].content[1].type, 'image_url');
    // 点“重新识别”（force）：不看缓存
    assert.equal((await b.svc.translateImage({ image: img1, mime: 'image/png', force: true })).text, 'luna 看的图');
    assert.equal(calls.length, 2);
  } finally {
    S.setFetch(null);
  }
});

test('gpt-6-luna 这个账号用不了：不会偷偷换成贵 10 倍的 terra——有备用引擎就用备用的并提示，没有就报错', async () => {
  // 没有备用引擎
  const a = makeSvc();
  await a.svc.patch({ engine: 'openai', engineV2: true, apiKeys: { openai: 'sk-o' } });
  let calls = fakeApi((c) => (c.host === 'api.openai.com' ? (c.model === LUNA ? notFound(c.model) : 'TERRA SHOULD NOT BE USED') : 'Hello from DeepSeek'));
  try {
    await assert.rejects(() => a.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' }), /gpt-6-luna/);
    assert.ok(calls.length >= 1 && calls.every((c) => c.model === LUNA), JSON.stringify(calls.map((c) => c.model)));
    await assert.rejects(() => a.svc.translate({ text: 'Hello there my friend', mode: 'read' }), /gpt-6-luna/);
    assert.ok(calls.every((c) => c.model === LUNA));
    await assert.rejects(() => a.svc.settingsHandlers['st:test']({}), /gpt-6-luna/);
  } finally {
    S.setFetch(null);
  }
  // 填了 DeepSeek 的 Key：用 DeepSeek，页面上提示原因
  const b = makeSvc();
  await b.svc.patch({ engine: 'openai', engineV2: true, apiKeys: { openai: 'sk-o', deepseek: 'sk-d' } });
  calls = fakeApi((c) => (c.host === 'api.openai.com' ? (c.model === LUNA ? notFound(c.model) : 'TERRA SHOULD NOT BE USED') : 'Hello from DeepSeek'));
  try {
    const r = await b.svc.translate({ text: '你好', mode: 'send', targetLang: 'English' });
    assert.equal(r.text, 'Hello from DeepSeek');
    assert.match(r.notice.text, /OpenAI 出错了：.*已自动改用 DeepSeek 翻译/);
    assert.ok(!calls.some((c) => c.model === TERRA), '没有去试 terra');
    assert.deepEqual([...new Set(calls.map((c) => c.host + ' ' + c.model))], ['api.openai.com ' + LUNA, 'api.deepseek.com deepseek-chat']);
  } finally {
    S.setFetch(null);
  }
});

test('主引擎是 DeepSeek、OpenAI 当备用：备用时用的也是 gpt-6-luna；DeepSeek 自己的缓存不受影响', async () => {
  const dsKey = S.hashKey(['read2', 'Simplified Chinese', 'deepseek-chat', 'Thanks a lot', '']);
  const { svc } = makeSvc({ 'translation-cache': { version: 2, entries: [[dsKey, { t: 'DeepSeek 翻的：多谢', l: 'English' }]] }, settings: { engine: 'deepseek', engineV2: true, apiKeys: { openai: 'sk-o', deepseek: 'sk-d' } } });
  const calls = fakeApi((c) => (c.host === 'api.deepseek.com' ? { status: 402, body: { error: { message: 'Insufficient Balance', type: 'unknown_error', param: null, code: 'invalid_request_error' } } } : 'Hello from OpenAI'));
  try {
    assert.equal((await svc.translate({ text: 'Thanks a lot', mode: 'read' })).text, 'DeepSeek 翻的：多谢');
    assert.equal(calls.length, 0);
    const r = await svc.translate({ text: '你好', mode: 'send', targetLang: 'English' });
    assert.equal(r.text, 'Hello from OpenAI');
    assert.equal(calls.filter((c) => c.host === 'api.openai.com')[0].model, LUNA);
    assert.ok(!calls.some((c) => c.model === TERRA));
  } finally {
    S.setFetch(null);
  }
});

test('没填 OpenAI 的 Key、实际由 DeepSeek 在翻的电脑：缓存还是记在 DeepSeek 名下，升级前后一样', async () => {
  const dsRead = S.hashKey(['read2', 'Simplified Chinese', 'deepseek-chat', 'See you tomorrow', '']);
  const dsSend = S.hashKey(['send', 'English', 'casual', 'deepseek-chat', '明天见', '']);
  const { svc, store } = makeSvc({ 'translation-cache': { version: 2, entries: [[dsRead, { t: '明天见（DeepSeek）', l: 'English' }], [dsSend, 'See you tomorrow (DeepSeek)']] }, settings: { engine: 'openai', engineV2: true, apiKeys: { deepseek: 'sk-d' } } });
  const calls = fakeApi((c) => (isSend(c) ? 'Fresh from DeepSeek' : '[[LANG: English]]\nDeepSeek 新翻的'));
  try {
    assert.equal((await svc.translate({ text: 'See you tomorrow', mode: 'read' })).text, '明天见（DeepSeek）');
    assert.equal((await svc.translate({ text: '明天见', mode: 'send', targetLang: 'English' })).text, 'See you tomorrow (DeepSeek)');
    assert.equal(calls.length, 0);
    assert.equal((await svc.translate({ text: '后天见', mode: 'send', targetLang: 'English' })).text, 'Fresh from DeepSeek');
    assert.ok(calls.every((c) => c.host === 'api.deepseek.com' && c.model === 'deepseek-chat'));
    await svc.flush();
    const keys = new Set(store['translation-cache'].entries.map((e) => e[0]));
    assert.ok(keys.has(S.hashKey(['send', 'English', 'casual', 'deepseek-chat', '后天见', ''])));
  } finally {
    S.setFetch(null);
  }
});
