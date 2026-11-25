require('../setup/mongodb');
const mongoose = require('mongoose');
const { changeLoggingPlugin, getLogHistoryModel } = require('../../dist');

describe('mongoose-log-history plugin - bulkWrite', () => {
  let Order;
  let UntrackedOrder;
  let LogHistory;

  beforeAll(() => {
    const buildSchema = () =>
      new mongoose.Schema({
        status: String,
        note: String,
        is_deleted: { type: Boolean, default: false },
      });

    const orderSchema = buildSchema();
    orderSchema.plugin(changeLoggingPlugin, {
      modelName: 'BulkOrder',
      trackedFields: [{ value: 'status' }, { value: 'note' }, { value: 'is_deleted' }],
      softDelete: { field: 'is_deleted', value: true },
      singleCollection: true,
      trackBulkWrite: true,
    });
    Order = mongoose.model('BulkOrder', orderSchema);

    const untrackedSchema = buildSchema();
    untrackedSchema.plugin(changeLoggingPlugin, {
      modelName: 'BulkOrderUntracked',
      trackedFields: [{ value: 'status' }],
      singleCollection: true,
    });
    UntrackedOrder = mongoose.model('BulkOrderUntracked', untrackedSchema);

    LogHistory = getLogHistoryModel('BulkOrder', true);
  });

  afterEach(async () => {
    await Order.deleteMany({});
    await UntrackedOrder.deleteMany({});
    await LogHistory.deleteMany({});
  });

  const logsFor = (id, change_type) => LogHistory.find({ model_id: id, change_type }).sort({ created_at: 1 }).lean();

  async function seed(docs) {
    const created = await Order.insertMany(docs);
    await LogHistory.deleteMany({});
    return created;
  }

  it('does not log bulkWrite when trackBulkWrite is not enabled', async () => {
    await UntrackedOrder.bulkWrite([{ insertOne: { document: { status: 'a' } } }]);

    expect(await LogHistory.countDocuments({ model: 'BulkOrderUntracked' })).toBe(0);
  });

  it('rejects a non-boolean trackBulkWrite option', () => {
    const schema = new mongoose.Schema({ status: String });
    expect(() =>
      schema.plugin(changeLoggingPlugin, { modelName: 'Bad', trackedFields: [], trackBulkWrite: 'yes' })
    ).toThrow('"trackBulkWrite" must be a boolean');
  });

  it('logs create for insertOne, using the _id that is actually stored', async () => {
    await Order.bulkWrite([{ insertOne: { document: { status: 'a' } } }]);

    const [order] = await Order.find().lean();
    const logs = await logsFor(order._id, 'create');
    expect(logs.length).toBe(1);
  });

  it('logs update for updateOne', async () => {
    const [order] = await seed([{ status: 'a' }]);

    await Order.bulkWrite([{ updateOne: { filter: { _id: order._id }, update: { $set: { status: 'b' } } } }]);

    const logs = await logsFor(order._id, 'update');
    expect(logs.length).toBe(1);
    expect(logs[0].logs).toEqual([
      expect.objectContaining({ field_name: 'status', from_value: 'a', to_value: 'b', change_type: 'edit' }),
    ]);
  });

  it('does not log an updateOne that changes no tracked fields', async () => {
    const [order] = await seed([{ status: 'a' }]);

    await Order.bulkWrite([{ updateOne: { filter: { _id: order._id }, update: { $set: { status: 'a' } } } }]);

    expect(await LogHistory.countDocuments()).toBe(0);
  });

  it('logs update for every document matched by updateMany', async () => {
    const orders = await seed([{ status: 'a' }, { status: 'a' }, { status: 'b' }]);

    await Order.bulkWrite([{ updateMany: { filter: { status: 'a' }, update: { $set: { status: 'z' } } } }]);

    for (const order of orders.slice(0, 2)) {
      const logs = await logsFor(order._id, 'update');
      expect(logs.length).toBe(1);
      expect(logs[0].logs[0].to_value).toBe('z');
    }
    expect((await logsFor(orders[2]._id, 'update')).length).toBe(0);
  });

  it('logs update for replaceOne, including fields the replacement removes', async () => {
    const [order] = await seed([{ status: 'a', note: 'keep me?' }]);

    await Order.bulkWrite([{ replaceOne: { filter: { _id: order._id }, replacement: { status: 'b' } } }]);

    const logs = await logsFor(order._id, 'update');
    expect(logs.length).toBe(1);
    const fields = Object.fromEntries(logs[0].logs.map((l) => [l.field_name, l]));
    expect(fields.status.to_value).toBe('b');
    expect(fields.note.change_type).toBe('remove');
  });

  it('logs a single delete for deleteOne even when the filter matches several documents', async () => {
    await seed([{ status: 'a' }, { status: 'a' }]);

    await Order.bulkWrite([{ deleteOne: { filter: { status: 'a' } } }]);

    expect(await LogHistory.countDocuments({ change_type: 'delete' })).toBe(1);
    const [remaining] = await Order.find().lean();
    expect((await logsFor(remaining._id, 'delete')).length).toBe(0);
  });

  it('logs delete for every document matched by deleteMany', async () => {
    const orders = await seed([{ status: 'a' }, { status: 'a' }, { status: 'b' }]);

    await Order.bulkWrite([{ deleteMany: { filter: { status: 'a' } } }]);

    for (const order of orders.slice(0, 2)) {
      expect((await logsFor(order._id, 'delete')).length).toBe(1);
    }
    expect((await logsFor(orders[2]._id, 'delete')).length).toBe(0);
  });

  it('logs a soft delete as delete', async () => {
    const [order] = await seed([{ status: 'a' }]);

    await Order.bulkWrite([{ updateOne: { filter: { _id: order._id }, update: { $set: { is_deleted: true } } } }]);

    expect((await logsFor(order._id, 'delete')).length).toBe(1);
    expect((await logsFor(order._id, 'update')).length).toBe(0);
  });

  it('logs create for an upsert whose filter has no _id, matching the stored _id', async () => {
    await Order.bulkWrite([
      { updateOne: { filter: { status: 'new' }, update: { $set: { note: 'hello' } }, upsert: true } },
    ]);

    const [order] = await Order.find().lean();
    expect(order).toEqual(expect.objectContaining({ status: 'new', note: 'hello' }));
    expect((await logsFor(order._id, 'create')).length).toBe(1);
  });

  it('logs create for an upsert whose filter has an _id', async () => {
    const _id = new mongoose.Types.ObjectId();

    await Order.bulkWrite([{ updateOne: { filter: { _id }, update: { $set: { status: 'a' } }, upsert: true } }]);

    expect(await Order.exists({ _id })).toBeTruthy();
    expect((await logsFor(_id, 'create')).length).toBe(1);
  });

  it('logs update (not create) for an upsert that matches an existing document', async () => {
    const [order] = await seed([{ status: 'a' }]);

    await Order.bulkWrite([
      { updateOne: { filter: { _id: order._id }, update: { $set: { status: 'b' } }, upsert: true } },
    ]);

    expect((await logsFor(order._id, 'update')).length).toBe(1);
    expect((await logsFor(order._id, 'create')).length).toBe(0);
  });

  it('diffs repeated operations on the same document against the previous operation', async () => {
    const [order] = await seed([{ status: 'a' }]);

    await Order.bulkWrite([
      { updateOne: { filter: { _id: order._id }, update: { $set: { status: 'b' } } } },
      { updateOne: { filter: { _id: order._id }, update: { $set: { status: 'c' } } } },
    ]);

    const logs = await logsFor(order._id, 'update');
    expect(logs.map((l) => [l.logs[0].from_value, l.logs[0].to_value])).toEqual([
      ['a', 'b'],
      ['b', 'c'],
    ]);
  });

  it('logs create then update when a document is inserted and updated in the same bulkWrite', async () => {
    const _id = new mongoose.Types.ObjectId();

    await Order.bulkWrite([
      { insertOne: { document: { _id, status: 'a' } } },
      { updateOne: { filter: { _id }, update: { $set: { status: 'b' } } } },
    ]);

    expect((await logsFor(_id, 'create')).length).toBe(1);
    const updates = await logsFor(_id, 'update');
    expect(updates.length).toBe(1);
    expect(updates[0].logs[0]).toEqual(expect.objectContaining({ from_value: 'a', to_value: 'b' }));
  });

  it('logs every operation in a mixed bulkWrite', async () => {
    const [toUpdate, toDelete] = await seed([{ status: 'a' }, { status: 'x' }]);

    await Order.bulkWrite([
      { insertOne: { document: { status: 'new' } } },
      { updateOne: { filter: { _id: toUpdate._id }, update: { $set: { status: 'b' } } } },
      { deleteOne: { filter: { _id: toDelete._id } } },
    ]);

    expect(await LogHistory.countDocuments({ change_type: 'create' })).toBe(1);
    expect((await logsFor(toUpdate._id, 'update')).length).toBe(1);
    expect((await logsFor(toDelete._id, 'delete')).length).toBe(1);
  });
});
