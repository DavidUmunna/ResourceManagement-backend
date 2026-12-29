// Keeps inventory stock in step with inventory logs: giving items out
// takes them off the item's quantity, and returning them (or deleting the
// log) puts them back. Every move is recorded in the Activity log that
// Inventory Management shows.
const InventoryItem = require('../models/inventory');
const Activity = require('../models/Activity');

class StockError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StockError';
  }
}

// How much of its item a log keeps out of stock: everything it lists,
// unless the items have come back.
function stockHeldBy({ item, quantity, status }) {
  return item && status !== 'returned' ? quantity : 0;
}

// What has to move when a log goes from holding `before.amount` of
// `before.item` to holding `after.amount` of `after.item`: at most one
// take and one give back.
function planStockChange(before, after) {
  const sameItem = before.item && after.item && String(before.item) === String(after.item);
  if (sameItem) {
    const diff = after.amount - before.amount;
    return {
      take: diff > 0 ? { item: after.item, amount: diff } : null,
      give: diff < 0 ? { item: after.item, amount: -diff } : null,
    };
  }
  return {
    take: after.item && after.amount > 0 ? { item: after.item, amount: after.amount } : null,
    give: before.item && before.amount > 0 ? { item: before.item, amount: before.amount } : null,
  };
}

// The Activity log is a record, not part of the stock change: a failure to
// write it is reported but does not undo the move.
async function recordActivity(action, item, amount, user) {
  try {
    await Activity.create({
      action,
      itemId: item._id,
      itemName: item.name,
      quantity: amount,
      category: item.category,
      user: user?.userId,
      userName: user?.name || 'Unknown',
    });
  } catch (err) {
    console.error(`Inventory activity not recorded (${action} ${amount} ${item.name}):`, err.message);
  }
}

// Takes `amount` off an item's stock in one atomic step, all or nothing.
// Throws StockError when there isn't enough.
async function takeStock(itemId, amount, user) {
  const item = await InventoryItem.findOneAndUpdate(
    { _id: itemId, quantity: { $gte: amount } },
    { $inc: { quantity: -amount } },
    { new: true, lean: true }
  );
  if (!item) {
    const current = await InventoryItem.findById(itemId).select('name quantity').lean();
    if (!current) throw new StockError('That inventory item no longer exists');
    throw new StockError(`Only ${current.quantity} ${current.name} left in stock`);
  }
  await recordActivity('Removed', item, amount, user);
  return item;
}

// Puts `amount` back on an item's stock. An item deleted from inventory
// since is skipped.
async function returnStock(itemId, amount, user) {
  const item = await InventoryItem.findOneAndUpdate(
    { _id: itemId },
    { $inc: { quantity: amount } },
    { new: true, lean: true }
  );
  if (item) await recordActivity('Added', item, amount, user);
  return item;
}

module.exports = { StockError, stockHeldBy, planStockChange, takeStock, returnStock };
