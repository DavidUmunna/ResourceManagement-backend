'use strict';

// v1 → v2 migration adapter.
//
// The v2 order draft was incomplete and could not be mounted safely. Until the
// order workflow is extracted behind a stable service interface, expose the
// proven implementation at both URLs. This gives clients exact behavioral
// parity without maintaining two divergent copies of the 47 order endpoints.
module.exports = require('../v1/orders');
