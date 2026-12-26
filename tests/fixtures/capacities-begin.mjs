import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {tablet} from './owned-report.mjs';

export const authorization = {
  issuer: 'https://api.capacities.io',
  authorization_endpoint: 'https://api.capacities.io/oauth/authorize',
  client_id: 'fixture-public-client',
  redirect_uri: 'http://127.0.0.1:48761/oauth/capacities/callback',
  resource: 'https://api.capacities.io',
  scopes: ['api:read', 'api:write', 'offline_access'],
  code_challenge_method: 'S256',
  authorization_response_iss_parameter_supported: true,
};

export function capacitiesBeginFixture({outcome = 'authorization-ready', authorizationFields = {}, beginHash, beforeBegin} = {}) {
  const observation = {...tablet, boot_id: randomUUID()};
  const facts = {tablet_id: randomUUID(), config_sha256: 'a'.repeat(64),
    connection_id: observation.connection_id, boot_id: observation.boot_id};
  const executable = 'b'.repeat(64);
  const calls = [];
  let consentBinding;
  const observer = {
    lastObservation: observation,
    cancel: () => ({contract_version: 1, status: 'cancelled', observation: null}),
    async observe() {
      return {contract_version: 1, status: 'observed', observation: this.lastObservation};
    },
    async runCapacities(request) {
      calls.push(structuredClone(request));
      const result = {status: 'observed', observation: this.lastObservation};
      if (request.selector === 'capture') {
        return {...result, executable_sha256: executable,
          capacities_oauth: {contract_version: 1, status: 'captured', ...facts}};
      }
      if (request.selector === 'begin') {
        await beforeBegin?.();
        assert.deepEqual(Object.keys(request).sort(), ['binding', 'budget_ms', 'selector']);
        consentBinding = structuredClone(request.binding);
        return {...result, executable_sha256: beginHash ?? executable,
          capacities_oauth: {contract_version: 1, status: outcome, ...request.binding,
            ...(outcome === 'authorization-ready' ? {authorization: {...authorization, ...authorizationFields}} : {})}};
      }
      assert.equal(request.selector, 'exchange');
      assert.deepEqual(request.binding, consentBinding);
      assert.equal(request.executable_sha256, executable);
      return {...result, secret_disposition: 'possibly-sent',
        capacities_oauth: {contract_version: 1, status: 'committed', ...request.binding,
          installed_config_sha256: 'c'.repeat(64), space_id: randomUUID()}};
    },
  };
  return {observer, calls};
}
