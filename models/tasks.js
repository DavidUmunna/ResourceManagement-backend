'use strict';
const mongoose = require('mongoose');

const { Schema } = mongoose;
const { TASK_STATUSES } = require('../constants/task.constants');

// ── Sub-schemas ──────────────────────────────────────────────────────────────

const statusHistorySchema = new Schema({
  from:  { type: String },
  to:    { type: String, required: true },
  by:    { type: Schema.Types.ObjectId, ref: 'user' },
  at:    { type: Date, default: Date.now },
  note:  { type: String },
}, { _id: false });

const blockerSchema = new Schema({
  reason:     { type: String, required: true },
  waitingOn:  { type: String },
  flaggedAt:  { type: Date, default: Date.now },
  status:     { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  decidedBy:  { type: Schema.Types.ObjectId, ref: 'user' },
  decidedAt:  { type: Date },
  resolvedAt: { type: Date },
});

const extensionSchema = new Schema({
  requestedDue: { type: Date, required: true },
  reason:       { type: String, required: true },
  status:       { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  decidedBy:    { type: Schema.Types.ObjectId, ref: 'user' },
  decidedAt:    { type: Date },
}, { _id: false });

const reviewSchema = new Schema({
  rating:     { type: Number, min: 1, max: 5, required: true },
  comment:    { type: String },
  reviewedBy: { type: Schema.Types.ObjectId, ref: 'user' },
  reviewedAt: { type: Date, default: Date.now },
}, { _id: false });

const scoreSchema = new Schema({
  quality:    { type: Number },
  timeliness: { type: Number },
  total:      { type: Number },
  lateDays:   { type: Number },
  computedAt: { type: Date },
}, { _id: false });

// ── Main schema ──────────────────────────────────────────────────────────────

const taskSchema = new Schema({
  // Required at the HTTP/service boundary for newly created tasks. They remain
  // optional here during migration so older, incomplete records can still be
  // opened, corrected and saved instead of becoming permanently unwritable.
  title:       { type: String, trim: true },
  description: { type: String },

  assignedTo: { type: Schema.Types.ObjectId, ref: 'user' },
  department: { type: Schema.Types.ObjectId, ref: 'Department' },
  createdBy:  { type: Schema.Types.ObjectId, ref: 'user' },

  dueDate: { type: Date },

  size:     { type: String, enum: ['S', 'M', 'L'],           default: 'M' },
  priority: { type: String, enum: ['Low', 'Normal', 'High'], default: 'Normal' },

  acceptanceCriteria: [{ type: String }],

  status: {
    type: String,
    enum: TASK_STATUSES,
    default: 'Pending',
  },

  startedAt:   { type: Date, default: null },
  submittedAt: { type: Date, default: null },
  acceptedAt:  { type: Date, default: null },
  completedAt: { type: Date, default: null }, // kept for compat; set equal to acceptedAt

  review:      reviewSchema,
  returns:     [{ reason: String, by: { type: Schema.Types.ObjectId, ref: 'user' }, at: { type: Date, default: Date.now } }],
  reopenCount: { type: Number, default: 0 },

  extension: extensionSchema,
  blockers:  [blockerSchema],

  statusHistory: [statusHistorySchema],

  score: scoreSchema,
  cycle: { type: Schema.Types.ObjectId, ref: 'ReviewCycle' },

  legacy: { type: Boolean, default: false },

  lastRemindedAt:       { type: Date, default: null }, // overdue/due-tomorrow reminder idempotency
  reviewLastRemindedAt: { type: Date, default: null }, // review-delay reminder idempotency

  source: {
    kind:      { type: String },
    messageId: { type: String },
  },
}, { timestamps: true });

taskSchema.index({ assignedTo: 1, status: 1 });
taskSchema.index({ department: 1, status: 1 });
taskSchema.index({ cycle: 1, assignedTo: 1 });

module.exports = mongoose.model('tasks', taskSchema);
