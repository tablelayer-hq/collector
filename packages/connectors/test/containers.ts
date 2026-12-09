import { randomBytes } from 'node:crypto';
import { GenericContainer } from 'testcontainers';

// Test containers on a shared host: unique names, ports bound to loopback only.

export class LoopbackContainer extends GenericContainer {
  constructor(image: string, prefix: string) {
    super(image);
    this.withName(`tbl-conn-${prefix}-${randomBytes(4).toString('hex')}`);
  }

  /** Exposes the ports on 127.0.0.1 instead of every host interface. */
  withLoopbackPorts(...ports: number[]): this {
    this.withExposedPorts(...ports);
    for (const p of ports) this.hostConfig.PortBindings = { ...this.hostConfig.PortBindings, [`${p}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: '0' }] };
    return this;
  }
}
