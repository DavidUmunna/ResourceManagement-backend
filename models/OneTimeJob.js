'use strict';
const mongoose = require('mongoose');
const { Schema } = mongoose;

// One record per one-time startup job (see services/oneTimeJobs.service.js).
// The unique name is what makes a job run once, even with several servers starting together.
const oneTimeJobSchema = new Schema({
  name:       { type: String, required: true, unique: true },
  status:     { type: String, enum: ['running', 'done'], default: 'running' },
  startedAt:  { type: Date, default: Date.now },
  finishedAt: { type: Date, default: null },
  result:     { type: Schema.Types.Mixed, default: null },
});

module.exports = mongoose.model('OneTimeJob', oneTimeJobSchema);
