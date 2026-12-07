export interface SpringState {
  position: number;
  velocity: number;
}

// Exact critically damped solution. Retargeting keeps the current position and
// velocity, and the result is independent of the display's refresh rate.
export function advanceSpring(
  state: SpringState,
  target: number,
  seconds: number,
  response = 0.32,
): SpringState {
  const omega = (2 * Math.PI) / response;
  const offset = state.position - target;
  const coefficient = state.velocity + omega * offset;
  const decay = Math.exp(-omega * seconds);
  return {
    position: target + (offset + coefficient * seconds) * decay,
    velocity: (state.velocity - omega * coefficient * seconds) * decay,
  };
}

export function projectMomentum(velocity: number, deceleration = 0.998) {
  return ((velocity / 1000) * deceleration) / (1 - deceleration);
}

export function rubberband(value: number) {
  const edge = Math.max(0, Math.min(1, value));
  const overshoot = value - edge;
  return edge + (overshoot * 0.55) / (1 + 0.55 * Math.abs(overshoot));
}
