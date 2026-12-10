import { EventEmitter } from "node:events";

const notificationEvents = new EventEmitter();

// Allow many simultaneous notification subscribers.
notificationEvents.setMaxListeners(0);

export default notificationEvents;
