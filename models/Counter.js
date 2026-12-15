const mongoose = require('mongoose');

// Named sequences, incremented atomically ($inc). One document per sequence, e.g.
// { _id: 'employeeId', seq: 42 }: the last employee number handed out.
const CounterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
}, { versionKey: false });

module.exports = mongoose.models.Counter || mongoose.model('Counter', CounterSchema);
