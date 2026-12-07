import { test } from "node:test";
import assert from "node:assert/strict";
import {
  advanceSpring,
  projectMomentum,
  rubberband,
} from "../web/src/lib/motion.ts";

test("drawer springs settle without overshoot and behave consistently across refresh rates", () => {
  const initial = { position: 0, velocity: 0 };
  let at60 = initial,
    at120 = initial;
  for (let frame = 0; frame < 60; frame++) {
    at60 = advanceSpring(at60, 1, 1 / 60);
    assert.ok(at60.position >= 0 && at60.position <= 1);
  }
  for (let frame = 0; frame < 120; frame++)
    at120 = advanceSpring(at120, 1, 1 / 120);
  assert.ok(Math.abs(at60.position - 1) < 0.00001);
  assert.ok(Math.abs(at60.position - at120.position) < 1e-12);
  assert.ok(Math.abs(at60.velocity - at120.velocity) < 1e-12);
});

test("reversing a moving spring preserves position and velocity at the handoff", () => {
  const moving = advanceSpring({ position: 0, velocity: 0 }, 1, 0.08);
  const reversed = advanceSpring(moving, 0, 0);
  assert.ok(Math.abs(reversed.position - moving.position) < 1e-12);
  assert.ok(Math.abs(reversed.velocity - moving.velocity) < 1e-12);
  const settled = advanceSpring(reversed, 0, 1);
  assert.ok(Math.abs(settled.position) < 0.00001);
});

test("release momentum chooses a destination in the direction of the flick", () => {
  assert.ok(0.8 + projectMomentum(-2) < 0.5);
  assert.ok(0.2 + projectMomentum(2) > 0.5);
  assert.equal(projectMomentum(0), 0);
});

test("drawer boundaries resist overshoot progressively without moving in-bounds content", () => {
  assert.equal(rubberband(0.4), 0.4);
  assert.ok(rubberband(-0.2) > -0.2 && rubberband(-0.2) < 0);
  assert.ok(rubberband(1.2) > 1 && rubberband(1.2) < 1.2);
  assert.ok(rubberband(1.4) - rubberband(1.2) < rubberband(1.2) - 1);
});
