import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createTrashService } from "./server/trash";
import { archiveSummaryRpc, cancelScheduledEmptyRpc, emptyArchiveRpc } from "./shared/trash";

export default function contribute(server: PluginServerContext) {
  const service = createTrashService({ notifications: server.notifications });

  server.handle(archiveSummaryRpc, (_input, context) => service.getSummary(context));
  server.handle(emptyArchiveRpc, (input, context) => service.empty(input, context));
  server.handle(cancelScheduledEmptyRpc, (_input, context) => service.cancelSchedule(context));

  const stops: Array<() => void> = [];
  stops.push(
    server.addHook("agent.turn.before", async (_payload, ctx) => {
      service.setPaseo(ctx.paseo);
      service.onAgentActivity();
    }),
  );
  stops.push(
    server.addHook("agent.create.after", async (_payload, ctx) => {
      service.setPaseo(ctx.paseo);
      service.onAgentActivity();
    }),
  );
  stops.push(
    server.addHook("agent.turn.after", async (_payload, ctx) => {
      service.setPaseo(ctx.paseo);
      service.onAgentSettled();
    }),
  );
  stops.push(
    server.addHook("agent.close.after", async (_payload, ctx) => {
      service.setPaseo(ctx.paseo);
      service.onAgentSettled();
    }),
  );
  stops.push(
    server.addHook("agent.archive.after", async (_payload, ctx) => {
      service.setPaseo(ctx.paseo);
      service.onAgentSettled();
    }),
  );

  return () => {
    for (const stop of stops.reverse()) stop();
    service.dispose();
  };
}

