import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assignmentIntervalInfo,
  compareIntervalViolation,
  normalizeAssignmentIntervalMonths,
} from './assignmentPreferences.mjs';

test('normalizes assignment intervals to a safe integer range', () => {
  assert.equal(normalizeAssignmentIntervalMonths('5'), 5);
  assert.equal(normalizeAssignmentIntervalMonths(-2), 0);
  assert.equal(normalizeAssignmentIntervalMonths(99), 24);
  assert.equal(normalizeAssignmentIntervalMonths('not-a-number'), 0);
});

test('reports when a person is still inside their preferred interval', () => {
  assert.deepEqual(
    assignmentIntervalInfo({ assignmentIntervalMonths: 5 }, 90),
    { months: 5, nearestGapDays: 90, targetDays: 150, daysRemaining: 60 },
  );
  assert.equal(assignmentIntervalInfo({ assignmentIntervalMonths: 5 }, 150), null);
  assert.equal(assignmentIntervalInfo({ assignmentIntervalMonths: 0 }, 1), null);
});

test('compareIntervalViolation orders outside first, then lowest violation ratio, then daysRemaining', () => {
  const lowRatio = assignmentIntervalInfo({ assignmentIntervalMonths: 5 }, 135); // 15/150 = 0.10
  const highRatio = assignmentIntervalInfo({ assignmentIntervalMonths: 1 }, 10); // 20/30 = 0.67
  const sameRatioFewerDays = assignmentIntervalInfo({ assignmentIntervalMonths: 1 }, 15); // 15/30 = 0.50
  const sameRatioMoreDays = assignmentIntervalInfo({ assignmentIntervalMonths: 2 }, 30); // 30/60 = 0.50
  assert.ok(compareIntervalViolation(null, lowRatio) < 0);
  assert.ok(compareIntervalViolation(lowRatio, highRatio) < 0);
  assert.ok(compareIntervalViolation(sameRatioFewerDays, sameRatioMoreDays) < 0);
});
