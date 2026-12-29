// Preloaded into a test device: it cannot find others on the local network, as two devices in different places could not.
import { Socket } from "node:dgram";
Socket.prototype.addMembership = () => { throw new Error("no local network in this test"); };
