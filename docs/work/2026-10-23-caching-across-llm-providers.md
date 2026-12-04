# How LLM Conversation Caching Actually Works

**Published:** October 23, 2026

When you continue a conversation with an AI model, does your app send only the newest message—or the entire conversation again?

For most standard LLM APIs, the answer is: **the app sends the full conversation on every request**.

That may sound wasteful, but providers avoid much of the repeated computation through a technique called **prefix caching**. The client resends the text, while the server reuses work it has already done.

## The short version

A typical conversation works like this:

1. The client sends the system instructions and the user’s first message.
2. The model may request a tool.
3. After the tool runs, the client sends a new request containing the system instructions, the user’s message, the model’s tool request, and the tool result.
4. The server recognizes the unchanged beginning of the conversation and may restore its cached computations for that section.
5. The model processes only the new part and generates the next response.

In other words:

> The conversation is usually stateless at the HTTP layer, but partially stateful inside the model server’s cache.

## What gets sent over the network?

Most conversational agent frameworks maintain a list of messages. Each time they call the model, they serialize that entire list into the HTTP request.

A measured test using `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` showed this behavior:

```chart:bars
title: messages sent in each request
initial request: 2
request after tool execution: 4
```

The initial request contained two messages:

```text
system → user
```

After the model requested a tool and the tool finished, the next request contained four:

```text
system → user → assistant tool call → tool result
```

The client did not send only the tool result. It resent everything that came before it.

This is normal for stateless endpoints such as OpenAI’s `/v1/chat/completions` and Anthropic’s `/v1/messages`. The server does not need a permanent conversation cursor because every request contains the context needed to answer it.

## If everything is resent, what does “caching” mean?

LLMs do expensive preparation before generating a response. They read the prompt and calculate internal attention data known as the **key-value cache**, or **KV cache**.

When a new request begins with the same tokens as an earlier one, the server may reuse those earlier calculations. This is called **prefix caching**:

```text
Previous request: [system instructions][user message]
New request:      [system instructions][user message][tool result]
                  └──── cached prefix ────┘└─ new work ─┘
```

The full text still travels over the network. What is saved is the expensive GPU work needed to process the unchanged prefix.

This distinction matters:

- **Network transmission:** the client usually sends the full history.
- **Model computation:** the server may process only the uncached suffix.
- **Response generation:** the model then produces new tokens as usual.

## How Anthropic handles caching

Anthropic’s API supports explicit cache markers. A client adapter can add a `cache_control` annotation to stable parts of the request, such as:

- the system prompt,
- the tool definitions, and
- the latest suitable boundary in the conversation.

These markers tell the provider which prefixes are useful cache boundaries. Even with the markers, the client continues to send the full message array.

In the inspected `pi-ai` Anthropic adapter, cache controls were added to the system prompt, the final tool definition, and the trailing message block.

## How OpenAI handles caching

OpenAI clients also send the complete message array on each standard chat-completions request.

Prefix caching is handled automatically on the server for eligible prompts. A client may additionally provide a `prompt_cache_key`, often derived from a session identifier. This can help route related requests to infrastructure that is more likely to have the relevant prefix available.

In the inspected `pi-ai` OpenAI adapter, the request was built from the full conversation and could include a session-based `prompt_cache_key`.

## How open-source model servers handle it

Open-source serving systems follow the same broad pattern. Clients send a complete prompt or message array through an OpenAI-compatible API, while the model server manages caching internally.

Two common examples are:

- **vLLM:** Automatic Prefix Caching identifies matching token blocks and reuses their KV-cache entries.
- **SGLang:** RadixAttention organizes cached prefixes in a radix tree, finds the longest matching prefix, and computes only the remaining tokens.

The algorithms differ, but the client-facing behavior is similar: send the whole request and let the server find reusable work.

## Why resending the conversation is usually acceptable

Text is relatively cheap to transmit. Model computation is not.

A conversation containing 10,000 tokens may amount to only tens of kilobytes of text, plus JSON overhead. Sending that payload is generally much faster and cheaper than running a large transformer across the same 10,000 tokens again.

Prefix caching therefore makes a practical trade:

> Spend a small amount of network bandwidth to save a large amount of GPU computation.

This design also keeps REST APIs simple. Any server can understand a request without retrieving hidden conversation state first, which makes retries and routing easier.

## Are delta-only conversations possible?

Yes. Stateful systems can allow a client to send only new events or messages. Examples include bidirectional WebSocket APIs and server-managed conversation threads.

However, these are different from the common stateless REST pattern. It is not yet clear how widely production agent frameworks use stateful, delta-based transport instead of full-history requests.

## The practical takeaway

When optimizing an LLM application, do not assume that a growing conversation stops crossing the network. With most standard APIs, it does not.

Instead, design the conversation so its beginning remains stable:

- Keep system instructions consistent.
- Avoid changing tool definitions unnecessarily.
- Place reusable reference material near the beginning.
- Append new messages rather than rewriting old ones.
- Use provider-specific cache controls or cache keys when available.

A stable prefix gives the server the best chance to reuse cached computation—even though the full conversation is still present in every request.

## How these findings were checked

The full-history behavior was measured with `@earendil-works/pi-coding-agent@1.4.0` and `@earendil-works/pi-ai@1.4.0`, running under Bun on macOS Darwin 24.3.0. The first request contained two messages and the request after tool execution contained four.

The provider-specific behavior was checked in these adapter implementations:

- Anthropic: `node_modules/@earendil-works/pi-ai/dist/api/anthropic-messages.js`
- OpenAI: `node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js`

The open-source caching descriptions are based on vLLM’s Automatic Prefix Caching documentation and the SGLang RadixAttention specification.

## Open questions

Two details still need broader measurement:

- Whether stateful, delta-based protocols will replace stateless REST calls in mainstream coding agents.
- How long public providers retain cached prefixes, especially under heavy load and memory pressure.
