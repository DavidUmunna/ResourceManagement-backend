'use strict';
const mongoose = require('mongoose');
const { Schema } = mongoose;

const reviewCycleSchema = new Schema({
  name:        { type: String, required: true },
  startDate:   { type: Date,   required: true },
  endDate:     { type: Date,   required: true },
  status:      { type: String, enum: ['open', 'closed'], default: 'open' },
  departments: [{ type: Schema.Types.ObjectId, ref: 'Department' }],
  closedAt:    { type: Date, default: null },
  closedBy:    { type: Schema.Types.ObjectId, ref: 'user', default: null },
}, { timestamps: true });

reviewCycleSchema.index({ status: 1, endDate: -1 });

module.exports = mongoose.model('ReviewCycle', reviewCycleSchema);
