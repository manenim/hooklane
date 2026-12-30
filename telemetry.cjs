const { NodeSDK } = require("@opentelemetry/sdk-node");
const { HttpInstrumentation } = require("@opentelemetry/instrumentation-http");
const { PgInstrumentation } = require("@opentelemetry/instrumentation-pg");
const sdk = new NodeSDK({
  serviceName: "hooklane",
  instrumentations: [
    new HttpInstrumentation(),
    new PgInstrumentation({ enhancedDatabaseReporting: false }),
  ],
});
sdk.start();
process.once("SIGTERM", () => sdk.shutdown());
