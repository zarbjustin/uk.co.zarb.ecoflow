'use strict';

// Proposed Flow outcomes for one simulated session. No SDK imports, callbacks,
// authorisation or commands. Each sample comes directly from the same pilot.
// An echo, selector change or lost link can never mean measured recovery.
const { Study } = require('./stream-5000-fake-peer.cjs');

class StudyFlowEvents {
  #pilot;
  #last;
  #done = false;

  constructor(study) {
    if (!(study instanceof Study)) throw Error('synthetic-only');
    this.#pilot = study.pilot;
  }

  sample() {
    if (this.#done) return;
    const { state, evidence, action } = this.#pilot.status;
    let event;
    if (state === 'review') {
      event = action === 'operator-stop-required' ? 'intervention-required' : 'request-blocked';
    } else if (state === 'released' && evidence.restored === true) {
      event = 'handback-confirmed';
    } else if (state === 'staging' || state === 'reducing') {
      event = 'target-requested';
    } else if (state === 'observed' && evidence.acknowledged === true
      && evidence.moved === true && evidence.within === true) {
      event = 'response-observed';
    } else if (['stop-due', 'releasing', 'verifying-release'].includes(state)) {
      event = 'stop-pending';
    }
    if (!event) return;
    const watts = ['target-requested','response-observed'].includes(event) ? evidence.requested : undefined;
    if (event === this.#last?.event && watts === this.#last.watts) return;
    this.#done = state === 'review' || state === 'released';
    this.#last = { event, watts };
    return watts === undefined ? { event } : { event, watts };
  }
}
module.exports = { StudyFlowEvents };
