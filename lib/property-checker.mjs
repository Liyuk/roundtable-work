const json = (value) => JSON.stringify(value);

const failure = (property, name, trace) => ({ verdict: 'fail', property, name, trace });

export function checkModel(model, { maxStates = 10000 } = {}) {
  const invariants = Object.entries(model.invariants ?? {});
  const queue = [{ state: model.init, trace: [] }];
  const seen = new Set([json(model.init)]);
  let goalReached = false;
  let head = 0;
  for (; head < queue.length && head < maxStates; head++) {
    const { state, trace } = queue[head];
    if (model.goal?.holds(state)) goalReached = true;
    for (const [name, holds] of invariants) {
      if (!holds(state)) return failure('invariant', name, trace);
    }
    for (const [name, action] of Object.entries(model.actions)) {
      const before = json(state);
      const enabled = action.guard(state);
      const path = [...trace, name];
      let next;
      let accepted = true;
      try {
        next = action.effect(state);
      } catch {
        accepted = false;
      }
      if (json(state) !== before) return failure('transition', name, path);
      if (enabled !== accepted) return failure('precondition', name, path);
      if (!accepted) continue;
      if (json(next) === undefined) return failure('state', name, path);
      if (action.post && !action.post(state, next)) return failure('postcondition', name, path);
      if (!seen.has(json(next))) {
        seen.add(json(next));
        queue.push({ state: next, trace: path });
      }
    }
  }
  if (model.goal && !goalReached) return failure('liveness', model.goal.name, []);
  return { verdict: 'pass', explored: head, complete: head >= queue.length };
}

const mutate = (value) => {
  if (typeof value === 'number') return value + 1;
  if (typeof value === 'boolean') return !value;
  return `${value}~`;
};

export function unpinnedFields(assertion, state, fields) {
  return fields.filter((field) => assertion({ ...state, [field]: mutate(state[field]) }));
}

export function boundaryGaps(cases, { min, max }) {
  const classes = {
    zero: (value) => value === 0,
    negative: (value) => value < 0,
    fraction: (value) => !Number.isInteger(value),
    outOfBounds: (value) => value < min || value > max,
  };
  return Object.keys(classes).filter((name) => !cases.some(classes[name]));
}
