import { randomUUID } from "node:crypto";
import {
  CreateTableCommand,
  DynamoDBClient,
  UpdateTimeToLiveCommand,
} from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import {
  createDynamoDBState,
  TABLE_DEFINITION,
  TTL_ATTRIBUTE,
} from "@blevinstein/chat-state-dynamodb";
import type { Message } from "chat";
import { inject, vi } from "vitest";
import { createGate, startFakeChat } from "./fake-platform.js";

export async function createFreshTable() {
  const endpoint = inject("dynamodbEndpoint");
  if (!endpoint) {
    throw new Error("DynamoDB tests must be named *.dynamo.test.ts to run in the dynamo project");
  }
  const tableName = `state-${randomUUID()}`;
  const client = new DynamoDBClient({
    endpoint,
    region: "us-east-1",
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
  });
  await client.send(new CreateTableCommand({ ...TABLE_DEFINITION, TableName: tableName }));
  await client.send(
    new UpdateTimeToLiveCommand({
      TableName: tableName,
      TimeToLiveSpecification: { AttributeName: TTL_ATTRIBUTE, Enabled: true },
    }),
  );
  return { tableName, client };
}

export async function scanItems({
  client,
  tableName,
}: Awaited<ReturnType<typeof createFreshTable>>): Promise<Record<string, unknown>[]> {
  const { Items } = await DynamoDBDocumentClient.from(client).send(
    new ScanCommand({ TableName: tableName, ConsistentRead: true }),
  );
  return Items ?? [];
}

export async function freshState() {
  const table = await createFreshTable();
  return { table, state: createDynamoDBState(table) };
}

const ids = (messages: Message[]) => messages.map((message) => message.id);

/** A queue-strategy fake chat whose handler for message `m1` blocks until `gate.open()`. */
export async function chatWithBlockedFirstMessage(concurrency: object) {
  const { table, state } = await freshState();
  const harness = await startFakeChat({
    state,
    concurrency: { strategy: "queue", ...concurrency },
  });
  const gate = createGate();
  const started = createGate();
  const handled = vi.fn<(id: string, skipped: string[]) => void>();
  harness.chat.onNewMention(async (_thread, message, context) => {
    handled(message.id, ids(context?.skipped ?? []));
    if (message.id === "m1") {
      started.open();
      await gate.opened;
    }
  });
  return { ...harness, table, state, gate, started, handled };
}
