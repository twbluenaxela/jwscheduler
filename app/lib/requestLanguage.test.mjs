import test from 'node:test';
import assert from 'node:assert/strict';
import { editionFor, languageChange } from './literatureEditions.mjs';
import { createTools } from './mcp/toolsCore.mjs';
import { dispatch } from './mcp/dispatch.mjs';
import { allocateShipment, handoutItem, matchShipmentLines } from './literatureShipments.mjs';
import { buildOrderList } from './literatureOrders.mjs';

const book = { id: 120, congregationId: 1, code: 'gwt1', name: '聖經導讀', category: 'book', hubGroup: null,
  language: 'CHT', format: 'standard', itemNumber: '9999', aliases: ['導讀'], issue: null, specialOrder: true,
  orderable: true, requestable: true, countable: null, active: true };

function fakeDb({ publications = [book], requests = [], deliveries = [] } = {}) {
  const pubs = publications.map((p) => ({ ...p }));
  const rows = requests.map((r) => ({ ...r }));
  const match = (row, where) => Object.entries(where).every(([k, v]) => row[k] === v);
  return {
    pubs, rows,
    person: { findMany: async () => [{ id: 90, name: '趙珊娜', serviceGroup: 'E', status: 'active' }] },
    publication: {
      findMany: async () => pubs,
      findFirst: async ({ where }) => pubs.find((p) => match(p, where)) ?? null,
      upsert: async ({ where, create }) => {
        const found = pubs.find((p) => match(p, where.congregationId_code_language_format));
        if (found) return found;
        const row = { id: 500 + pubs.length, ...create };
        pubs.push(row);
        return row;
      },
    },
    literatureRequest: {
      create: async ({ data }) => { const row = { id: 45 + rows.length, ...data }; rows.push(row); return row; },
      findFirst: async ({ where }) => rows.find((r) => r.id === where.id) ?? null,
      findMany: async () => rows.map((r) => ({ ...r, publication: pubs.find((p) => p.id === r.publicationId) })),
      update: async ({ where, data }) => {
        const row = rows.find((r) => r.id === where.id);
        Object.assign(row, data);
        return { ...row, publication: pubs.find((p) => p.id === row.publicationId) };
      },
    },
    literatureDelivery: { count: async ({ where }) => deliveries.filter((d) => d.requestId === where.requestId).length },
  };
}
const tools = createTools({ quantity: (v) => v, note: (v) => v || null, status: (v) => v, id: Number,
  nonnegative: (v) => v, validateMonth: (v) => v });
const invoke = (db, name, args) => dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  { db, congregationId: 1, user: { canLiterature: true } }, tools).then((r) => r.result);

test('editionFor keeps a matching language and creates a missing edition once', async () => {
  const db = fakeDb();
  assert.equal((await editionFor(db, 1, book, 'CHT')).id, 120);
  const english = await editionFor(db, 1, book, 'ENG');
  assert.notEqual(english.id, 120);
  assert.deepEqual([english.code, english.language, english.format, english.name, english.specialOrder, english.itemNumber ?? null],
    ['gwt1', 'ENG', 'standard', '聖經導讀', true, null]);
  assert.equal(english.requestable, false, 'a new edition stays off the public form');
  assert.equal((await editionFor(db, 1, book, 'ENG')).id, english.id);
  assert.equal(db.pubs.length, 2);
  await assert.rejects(editionFor(db, 1, book, 'FRA'), /語言/);
});

test('changing language repoints the request and re-queues an ordered one', async () => {
  const db = fakeDb();
  const ordered = { id: 45, publicationId: 120, status: 'ordered' };
  const patch = await languageChange(db, 1, ordered, 'ENG');
  assert.notEqual(patch.publicationId, 120);
  assert.equal(patch.status, 'pending');
  assert.equal('status' in await languageChange(db, 1, { ...ordered, status: 'pending' }, 'ENG'), false);
  assert.deepEqual(await languageChange(db, 1, ordered, 'CHT'), {});
});

test('a delivered request keeps its language', async () => {
  await assert.rejects(languageChange(fakeDb(), 1, { id: 45, publicationId: 120, status: 'delivered' }, 'ENG'), /已發/);
  const partly = fakeDb({ deliveries: [{ requestId: 45 }] });
  await assert.rejects(languageChange(partly, 1, { id: 45, publicationId: 120, status: 'received' }, 'ENG'), /已發/);
});

test('add_request defaults to Chinese and honours language even when two editions exist', async () => {
  const db = fakeDb();
  const english = await invoke(db, 'add_request', { person: '趙珊娜', publication: 'gwt1', language: 'ENG' });
  assert.equal(english.isError, undefined);
  assert.match(english.content[0].text, /英文/);
  assert.equal(db.pubs.find((p) => p.id === db.rows[0].publicationId).language, 'ENG');
  await invoke(db, 'add_request', { person: '趙珊娜', publication: 'gwt1' });
  assert.equal(db.rows[1].publicationId, 120);
  const bad = await invoke(db, 'add_request', { person: '趙珊娜', publication: 'gwt1', language: 'FRA' });
  assert.equal(bad.isError, true);
  assert.equal(db.rows.length, 2);
});

test('update_request changes language and the reply and open list show it', async () => {
  const db = fakeDb({ requests: [{ id: 45, personId: 90, publicationId: 120, quantity: 1, status: 'pending', note: '要英文版' }] });
  const updated = await invoke(db, 'update_request', { request_id: '45', language: 'ENG', note: '' });
  assert.match(updated.content[0].text, /gwt1（英文）/);
  assert.equal(updated.structuredContent.data.publication.language, 'ENG');
  assert.equal(db.rows[0].note, null);
  const list = await invoke(db, 'list_open_requests', {});
  assert.match(list.content[0].text, /gwt1（英文）/);
});

test('mark_delivered finds a title listed on two slip lines', async () => {
  const db = fakeDb({ requests: [{ id: 45, personId: 90, publicationId: 120, quantity: 1, status: 'received' }] });
  db.shipment = { findFirst: async () => ({ id: 9, slipNumber: '1',
    lines: [{ shipmentId: 9, publicationId: 120, quantity: 1 }, { shipmentId: 9, publicationId: 120, quantity: 1 }] }) };
  db.literatureSubscription = { findMany: async () => [] };
  db.literatureDelivery = { findMany: async () => [], create: async ({ data }) => ({ ...data, deliveredAt: new Date() }) };
  db.$transaction = async (fn) => fn(db);
  const result = await invoke(db, 'mark_delivered', { slip_number: '1', person: '趙珊娜', publication: 'gwt1' });
  assert.equal(result.isError, undefined, result.content[0].text);
});

test('order list totals each title and language separately, in text and in data', async () => {
  const english = { ...book, id: 501, language: 'ENG' };
  const requests = [
    { id: 1, publicationId: 120, quantity: 2, status: 'pending', person: { name: '甲' } },
    { id: 2, publicationId: 501, quantity: 1, status: 'pending', person: { name: '趙珊娜' } },
  ];
  const list = buildOrderList({ requests, publications: [book, english], counts: [], subscriptions: [], shipments: [], deliveries: [], people: [] });
  assert.deepEqual(list.toOrder.map((r) => [r.hubCode, r.order]).sort(), [['gwt1-CH', 2], ['gwt1-E', 1]]);

  const db = fakeDb({ publications: [book, english] });
  db.literatureRequest.findMany = async () => requests;
  db.literatureSubscription = { findMany: async () => [] };
  db.literatureDelivery = { findMany: async () => [] };
  db.inventoryCount = { findMany: async () => [] };
  db.shipment = { findMany: async () => [] };
  const result = await invoke(db, 'get_order_list', {});
  assert.match(result.content[0].text, /gwt1-E 英文 ×1/);
  assert.match(result.content[0].text, /gwt1-CH 中文 ×2/);
  const data = result.structuredContent.data;
  assert.deepEqual(data.toOrder.map((r) => [r.hubCode, r.order, r.publication.language]).sort(),
    [['gwt1-CH', 2, 'CHT'], ['gwt1-E', 1, 'ENG']]);
  assert.equal(data.toOrder.find((r) => r.hubCode === 'gwt1-E').requests[0].personName, '趙珊娜');
});

test('an English packing-slip line reaches only the English request and keeps its label', () => {
  const english = { ...book, id: 501, language: 'ENG' };
  const [line] = matchShipmentLines([{ code: 'gwt1', language: 'ENG', title: 'x', largePrint: false, quantity: 1 }], [book, english]);
  assert.equal(line.publicationId, 501);
  const [allocation] = allocateShipment({ lines: [{ ...line, shipmentId: 9 }], publications: [book, english], subscriptions: [], deliveries: [],
    people: [{ id: 1, name: '甲', status: 'active' }, { id: 90, name: '趙珊娜', status: 'active' }],
    requests: [{ id: 1, personId: 1, publicationId: 120, quantity: 1, status: 'pending' },
      { id: 2, personId: 90, publicationId: 501, quantity: 1, status: 'pending' }],
    shippedAt: null });
  assert.deepEqual(allocation.recipients.map((r) => r.name), ['趙珊娜']);
  assert.equal(handoutItem(english, allocation.recipients[0]).label, '聖經導讀 英');
  assert.equal(handoutItem(book, allocation.recipients[0]).label, '聖經導讀');
});
