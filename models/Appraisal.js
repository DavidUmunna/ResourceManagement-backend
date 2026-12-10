'use strict';
const mongoose = require('mongoose');
const { Schema } = mongoose;

const appraisalSchema = new Schema({
  cycle:      { type: Schema.Types.ObjectId, ref: 'ReviewCycle', required: true },
  user:       { type: Schema.Types.ObjectId, ref: 'user',        required: true },
  department: { type: Schema.Types.ObjectId, ref: 'Department',  required: true },

  scores: {
    task:    { type: Number, default: null },
    overall: { type: Number, default: null },
  },
  band:  { type: String, default: null },
  notes: { type: String, default: '' },

  status:         { type: String, enum: ['draft', 'submitted', 'acknowledged'], default: 'draft' },
  submittedAt:    { type: Date, default: null },
  acknowledgedAt: { type: Date, default: null },
  submittedBy:    { type: Schema.Types.ObjectId, ref: 'user', default: null },
}, { timestamps: true });

appraisalSchema.index({ cycle: 1, user: 1 }, { unique: true });
appraisalSchema.index({ cycle: 1, department: 1 });

module.exports = mongoose.model('Appraisal', appraisalSchema);
