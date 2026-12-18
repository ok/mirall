// @ts-check
// The fault screen's words, by the fault and by whether the login service is on. With it on a plain
// quit leaves the back end running, so "quit and open again" would not do what it says: the advice
// names the command that stops it instead. A back end already running is not fixed by either.
/** @import { ChannelFault } from '../ipc/ipc.js' */

/** @type {Record<ChannelFault, { title: string, body: string, serviceBody: string }>} */
const COPY = {
  protocol: { title: 'workerFault.protocolTitle', body: 'workerFault.protocolBody', serviceBody: 'workerFault.protocolBodyService' },
  budget: { title: 'workerFault.budgetTitle', body: 'workerFault.budgetBody', serviceBody: 'workerFault.budgetBodyService' },
  'already-running': { title: 'workerFault.alreadyRunningTitle', body: 'workerFault.alreadyRunningBody', serviceBody: 'workerFault.alreadyRunningBody' },
}

/** @param {ChannelFault} kind @param {boolean} serviceOn @returns {{ title: string, body: string }} */
export function workerFaultCopy(kind, serviceOn) {
  const copy = COPY[kind]
  return { title: copy.title, body: serviceOn ? copy.serviceBody : copy.body }
}
