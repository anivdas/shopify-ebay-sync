import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'ses-sync-'));
Object.assign(process.env, {
  SHOPIFY_SHOP: 'test-store',
  SHOPIFY_ACCESS_TOKEN: 'shpat_test',
  EBAY_CLIENT_ID: 'cid',
  EBAY_CLIENT_SECRET: 'csecret',
  EBAY_RUNAME: 'ru',
});

const { get, run, setState, setToken, updateSettings } = await import('../src/db.ts');
const { processEbayOrders, syncShopifyToEbay } = await import('../src/sync.ts');

type Call = { url: string; body: any };
let calls: Call[] = [];
let shopifyAvailable = 5;
let variantPrice = '100.00';
let productTitle = 'Test item';
let orders: any[] = [];
let bulkRejects = false;
let zeroRefused = false;
let endedOnEbay = false;
let offerStatus = 'PUBLISHED';

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ url, body });
  if (url.includes('myshopify.com') && url.includes('graphql')) {
    const q: string = body.query;
    if (q.includes('inventoryLevels'))
      return json({ data: { inventoryItem: { inventoryLevels: { nodes: [{ location: { id: 'gid://shopify/Location/1', name: 'Main' }, quantities: [{ name: 'available', quantity: shopifyAvailable }] }] } } } });
    if (q.includes('inventoryAdjustQuantities')) {
      shopifyAvailable += body.variables.input.changes[0].delta;
      return json({ data: { inventoryAdjustQuantities: { userErrors: [] } } });
    }
    if (q.includes('nodes(ids'))
      return json({
        data: {
          nodes: [{ id: 'gid://shopify/ProductVariant/11', price: variantPrice, compareAtPrice: null, inventoryQuantity: shopifyAvailable, inventoryItem: { id: 'gid://shopify/InventoryItem/22', tracked: true, unitCost: { amount: '60.00' } }, product: { id: 'gid://shopify/Product/33', status: 'ACTIVE', title: productTitle, tags: [], productType: '', vendor: '', collections: { nodes: [] } } }],
        },
      });
  }
  if (url.includes('/sell/fulfillment/v1/order')) return json({ orders, total: orders.length });
  if (url.includes('/bulk_update_price_quantity') && bulkRejects)
    return json(
      {
        responses: body.requests.flatMap((r: any) => [
          { sku: r.sku, statusCode: 200 },
          { offerId: r.offers[0].offerId, statusCode: 400, errors: [{ errorId: 25001, message: 'Offer is not available', longMessage: 'The offer is no longer published' }] },
        ]),
      },
      400,
    );
  if (url.includes('/bulk_update_price_quantity') && zeroRefused && body.requests[0].shipToLocationAvailability?.quantity === 0)
    return json({ responses: [{ sku: body.requests[0].sku, offerId: 'O1', statusCode: 400, errors: [{ errorId: 25004, message: 'The eBay listing associated with the inventory item, or the unpublished offer has an invalid quantity. The quantity must be a valid number greater than 0.' }] }] }, 400);
  if (url.includes('/bulk_update_price_quantity') && endedOnEbay)
    return json({ responses: [{ sku: body.requests[0].sku, statusCode: 400, errors: [{ errorId: 25002, message: 'A user error has occurred. You are not allowed to revise an ended item "L1".' }] }] }, 400);
  if (url.includes('/sell/inventory/v1/inventory_item/')) return new Response(null, { status: 204 });
  if (url.endsWith('/offer/O1/publish') && endedOnEbay) return (endedOnEbay = false), (offerStatus = 'PUBLISHED'), json({ listingId: 'L3' });
  if (url.endsWith('/offer/O1/withdraw')) return (offerStatus = 'UNPUBLISHED'), json({ listingId: 'L1' });
  if (url.endsWith('/offer/O1/publish')) return (offerStatus = 'PUBLISHED'), json({ listingId: 'L2' });
  if (url.includes('/bulk_update_price_quantity')) return json({ responses: body.requests.map((r: any) => ({ sku: r.sku, statusCode: 200 })) });
  if (url.includes('/sell/inventory/v1/offer/')) return json({ offerId: 'O1', sku: 'SKU1', status: offerStatus, listing: { listingId: 'L1', listingStatus: 'ACTIVE' } });
  throw new Error(`Unmocked fetch: ${url}`);
}) as typeof fetch;

setToken('ebay_refresh', 'refresh', Date.now() + 365 * 86400_000);
setToken('ebay_access', 'access', Date.now() + 3600_000);

const order = (cancelled = false) => ({
  orderId: 'ORD-1',
  creationDate: new Date().toISOString(),
  lastModifiedDate: new Date().toISOString(),
  orderFulfillmentStatus: 'NOT_STARTED',
  orderPaymentStatus: 'PAID',
  cancelStatus: { cancelState: cancelled ? 'CANCELED' : 'NONE_REQUESTED' },
  lineItems: [{ lineItemId: 'LI-1', sku: 'SKU1', title: 'Test item', quantity: 2, lineItemCost: { value: '233.98' }, total: { value: '233.98' } }],
});

beforeEach(() => {
  calls = [];
  bulkRejects = false;
  zeroRefused = false;
  endedOnEbay = false;
  offerStatus = 'PUBLISHED';
  run('DELETE FROM ebay_listings');
  run('DELETE FROM processed_orders');
  updateSettings({ dryRun: false, quantityBuffer: 0, priceGuardPct: 30, restockOnCancel: true });
  shopifyAvailable = 5;
  variantPrice = '100.00';
  productTitle = 'Test item';
  const res = run(
    `INSERT INTO ebay_listings (kind, shopify_product_id, product_title, title, category_id, status, ebay_listing_id, fulfillment_policy_id, payment_policy_id, return_policy_id, merchant_location_key)
     VALUES ('single', 'gid://shopify/Product/33', 'Test item', 'Test item', '123', 'published', 'L1', 'f', 'p', 'r', 'loc')`,
  );
  run(
    `INSERT INTO listing_items (listing_id, shopify_variant_id, shopify_inventory_item_id, sku, offer_id, shopify_price, shopify_qty, shopify_status, ebay_price, ebay_qty, markup_pct)
     VALUES (?, 'gid://shopify/ProductVariant/11', 'gid://shopify/InventoryItem/22', 'SKU1', 'O1', 100, 5, 'ACTIVE', 116.99, 5, 16.99)`,
    Number(res.lastInsertRowid),
  );
  setState('ordersCursor', new Date(Date.now() - 3600_000).toISOString());
});

const adjustCalls = () => calls.filter((c) => c.body?.query?.includes('inventoryAdjustQuantities'));

test('an eBay sale reduces Shopify stock exactly once', async () => {
  orders = [order()];
  await processEbayOrders();
  assert.equal(shopifyAvailable, 3);
  const [adj] = adjustCalls();
  assert.equal(adj.body.variables.input.changes[0].delta, -2);
  assert.equal(adj.body.variables.input.changes[0].changeFromQuantity, null);
  assert.ok(adj.body.variables.key, 'idempotency key is sent');
  assert.equal(get<{ status: string }>(`SELECT status FROM processed_orders WHERE order_id = 'ORD-1'`)!.status, 'applied');

  calls = [];
  await processEbayOrders();
  assert.equal(adjustCalls().length, 0, 'the same order is never applied twice');
  assert.equal(shopifyAvailable, 3);
});

test('a cancelled eBay order puts the stock back', async () => {
  orders = [order()];
  await processEbayOrders();
  orders = [order(true)];
  await processEbayOrders();
  assert.equal(shopifyAvailable, 5);
  assert.equal(get<{ status: string }>(`SELECT status FROM processed_orders WHERE order_id = 'ORD-1'`)!.status, 'restocked');
});

test('Shopify stock changes are pushed to eBay with the buffer applied', async () => {
  updateSettings({ quantityBuffer: 1 });
  shopifyAvailable = 4;
  await syncShopifyToEbay();
  const push = calls.find((c) => c.url.includes('bulk_update_price_quantity'));
  assert.ok(push);
  assert.equal(push!.body.requests[0].shipToLocationAvailability.quantity, 3);
  assert.equal(get<{ ebay_qty: number }>(`SELECT ebay_qty FROM listing_items WHERE sku = 'SKU1'`)!.ebay_qty, 3);
});

test('a large price jump is held for review instead of pushed', async () => {
  variantPrice = '200.00';
  await syncShopifyToEbay();
  const push = calls.find((c) => c.url.includes('bulk_update_price_quantity'));
  assert.equal(push?.body.requests[0].offers[0].price, undefined, 'price not changed on eBay');
  const item = get<{ held_price: number; ebay_price: number }>(`SELECT held_price, ebay_price FROM listing_items WHERE sku = 'SKU1'`)!;
  assert.equal(item.ebay_price, 116.99);
  assert.ok(item.held_price > 230 && item.held_price <= 234);
});

test('price follows Shopify within the markup range', async () => {
  variantPrice = '110.00';
  await syncShopifyToEbay();
  const push = calls.find((c) => c.url.includes('bulk_update_price_quantity'))!;
  const price = Number(push.body.requests[0].offers[0].price.value);
  assert.ok(price >= 126.5 && price <= 128.7, `price ${price} within +15..17% of 110`);
});

test('a listing whose title gains "Pre-Order" is paused at 0 and resumes when it is removed', async () => {
  productTitle = 'Test item [Pre-Order]';
  await syncShopifyToEbay();
  let push = calls.find((c) => c.url.includes('bulk_update_price_quantity'))!;
  assert.equal(push.body.requests[0].shipToLocationAvailability.quantity, 0);
  let l = get<{ status: string; excluded_reason: string }>(`SELECT status, excluded_reason FROM ebay_listings`)!;
  assert.equal(l.status, 'paused');
  assert.match(l.excluded_reason, /pre-order/i);

  calls = [];
  productTitle = 'Test item';
  await syncShopifyToEbay();
  push = calls.find((c) => c.url.includes('bulk_update_price_quantity'))!;
  assert.equal(push.body.requests[0].shipToLocationAvailability.quantity, 5);
  l = get<{ status: string; excluded_reason: string }>(`SELECT status, excluded_reason FROM ebay_listings`)!;
  assert.equal(l.status, 'published');
  assert.equal(l.excluded_reason, null);
});

test('dry-run mode changes nothing', async () => {
  updateSettings({ dryRun: true });
  orders = [order()];
  await processEbayOrders();
  assert.equal(adjustCalls().length, 0);
  assert.equal(shopifyAvailable, 5);
});

test("eBay's per-SKU reasons are kept when it rejects the whole batch with a 400", async () => {
  bulkRejects = true;
  shopifyAvailable = 4;
  const summary = await syncShopifyToEbay();
  assert.match(summary, /1 failed/);
  assert.equal(get<{ last_error: string }>(`SELECT last_error FROM listing_items WHERE sku = 'SKU1'`)!.last_error, 'The offer is no longer published (eBay error 25001)');
  const log = get<{ message: string; data: string }>(`SELECT message, data FROM activity WHERE type = 'sync.push' ORDER BY id DESC LIMIT 1`)!;
  assert.match(log.message, /SKU1: The offer is no longer published/);
  assert.equal(JSON.parse(log.data).ebayResponse.length, 2, "eBay's raw answer is kept in the details");
});

test("when eBay refuses quantity 0 (out-of-stock option off), the sold-out listing is ended and relisted on restock", async () => {
  zeroRefused = true;
  shopifyAvailable = 0;
  const summary = await syncShopifyToEbay();
  assert.match(summary, /1 updated, 0 failed/);
  assert.ok(calls.some((c) => c.url.endsWith('/offer/O1/withdraw')), 'listing ended so it cannot be oversold');
  assert.equal(get<{ status: string }>('SELECT status FROM ebay_listings')!.status, 'out_of_stock');
  assert.equal(get<{ ebay_qty: number; last_error: string | null }>(`SELECT ebay_qty, last_error FROM listing_items WHERE sku = 'SKU1'`)!.ebay_qty, 0);

  calls = [];
  await syncShopifyToEbay();
  assert.ok(!calls.some((c) => c.url.includes('bulk_update_price_quantity')), 'nothing is re-sent while still sold out');

  shopifyAvailable = 3;
  await syncShopifyToEbay();
  assert.ok(calls.some((c) => c.url.endsWith('/offer/O1/publish')), 'relisted once Shopify has stock');
  const l = get<{ status: string; ebay_listing_id: string }>('SELECT status, ebay_listing_id FROM ebay_listings')!;
  assert.deepEqual([l.status, l.ebay_listing_id], ['published', 'L2']);
});

test('restocking a listing that eBay ended (sold out) relists it instead of failing every run', async () => {
  endedOnEbay = true;
  run(`UPDATE listing_items SET ebay_qty = 0, shopify_qty = 0`);
  shopifyAvailable = 1;
  const summary = await syncShopifyToEbay();
  assert.match(summary, /1 updated, 0 failed/);
  const publishedAt = calls.findIndex((c) => c.url.endsWith('/offer/O1/publish'));
  assert.ok(publishedAt > 0, 'offer published again');
  assert.ok(calls.findIndex((c) => c.url.includes('/inventory_item/')) < publishedAt, 'stock is set before publishing');
  const l = get<{ status: string; ebay_listing_id: string }>('SELECT status, ebay_listing_id FROM ebay_listings')!;
  assert.deepEqual([l.status, l.ebay_listing_id], ['published', 'L3']);
  assert.equal(get<{ ebay_qty: number }>(`SELECT ebay_qty FROM listing_items WHERE sku = 'SKU1'`)!.ebay_qty, 1);
});

test('a sold-out listing that eBay already ended is recorded as out of stock, not an error', async () => {
  endedOnEbay = true;
  shopifyAvailable = 0;
  const summary = await syncShopifyToEbay();
  assert.match(summary, /1 updated, 0 failed/);
  assert.equal(get<{ status: string }>('SELECT status FROM ebay_listings')!.status, 'out_of_stock');
  assert.ok(!calls.some((c) => c.url.endsWith('/publish')), 'nothing to relist without stock');
});
