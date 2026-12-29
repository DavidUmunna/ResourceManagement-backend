'use strict';
const mongoose = require('mongoose');
const { Schema } = mongoose;

const metricSchema = new Schema({
  name:      { type: String, required: true },
  unit:      { type: String, default: '' },
  target:    { type: Number, required: true },
  direction: { type: String, enum: ['higher', 'lower'], default: 'higher' },
  weight:    { type: Number, default: 1 },
}, { _id: false });

const bandSchema = new Schema({
  label: { type: String, required: true },
  min:   { type: Number, required: true },
  max:   { type: Number, required: true },
}, { _id: false });

const kpiTemplateSchema = new Schema({
  role:    { type: String, required: true, unique: true },
  metrics: [metricSchema],
  bands: {
    type: [bandSchema],
    default: [
      { label: 'Needs Improvement', min: 0,  max: 64  },
      { label: 'Satisfactory',      min: 65, max: 84  },
      { label: 'Outstanding',       min: 85, max: 100 },
    ],
  },
}, { timestamps: true });

module.exports = mongoose.model('KpiTemplate', kpiTemplateSchema);
