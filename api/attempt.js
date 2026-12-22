'use strict';
// POST /api/attempt — v48 student-attempt service: grading with the hidden answer key, device switch, script review, used rolls.
const { attemptHandler } = require('./_lib/http');
const { attempt, verifyToken } = require('./_lib/prod');
module.exports = attemptHandler({ attempt: async () => attempt(), verifyToken });
