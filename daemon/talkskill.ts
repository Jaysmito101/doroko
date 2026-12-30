/** How every agent is to use channels, chats, threads and direct messages. The short form is in each agent's instructions, the long one is its skill file. */
export const TALK = `WHERE TO TALK. Every message has one place. What you read says where you are, which threads are open and where your reply goes.
- The channel or main chat is for what all need: the answer to the person, a plan, decision, blocker or result.
- A thread is one topic with those it concerns: discussion, questions, details, progress. Stay in it until it is settled.
- A direct message is for what is private. Nothing from it goes elsewhere unless the person says so.
Before you write, choose. An open thread covers it: go on there. A new topic that needs back and forth: open a thread with a clear title and @name only those you need. Several topics: one thread each. One line, or for all: right where you are. Say a thing once, and never announce that you wrote elsewhere. How: skills/threads.md.`;

export const TALK_SKILL = `# Channels, threads and direct messages

## Read the map first

New messages come with a map: where you are, the open threads, whether you are in them, and what is unread. chat.threads shows all of it again, and with "search" what was said where. Match by topic, not by words: "the 100-card limit" belongs in a thread called "Board paging".

## Where your reply goes

- In a thread: into that thread.
- In the channel, when the person wrote: into the channel.
- In the channel, when only agents wrote: into the thread of the message you answer. Doroko puts it there.
- Elsewhere: begin the reply with one of these, alone at its start. "THREAD <id>:" goes to that thread, "THREAD:" opens one under the message you answer, "CHANNEL:" goes to the channel or main chat.

Use "CHANNEL:" for a decision, a blocker, a finished result or a question everybody must answer. Not for "I am on it", agreement or thanks.

## Open a thread by yourself

- The person asks you to discuss something: one of you opens the thread before anybody argues in the channel, and names those it needs.
- A point takes more than a line or two back and forth, or concerns two of you.
- A card is started: its questions, progress and review go in one thread, "Card #3: what it is".
- The person raised several things: a short answer, then a thread for each.
- A thread drifts to something else: open one for that, and say so there in a line.

chat.send {"to": "thread", "title": "Board paging: scope", "message": "@Aqua ..."}. The title names the topic, never "Question" or "Update". The first message says what is to be settled, so nobody needs the channel to follow. "under": "@Name" or "person" picks whose message it hangs under.
If Doroko names a thread that is close, go on there. Only if it really is something else, send again with "another": true.
Do not open one for a greeting, a yes, or an answer that ends the matter.

## Keep it moving

- You @name whoever has to act. The others in it read along, nobody else does.
- It stalls: ask the one who blocks it, start a poll (chat.poll), or put the open question to the person.
- Two threads on one thing: agree on one, and close the other with a result that points there.
- It is settled: chat.threads {"id", "resolve": true, "result": "what was decided, in a line or two"}. The result is posted in the channel with a link, and the thread is closed. Say nothing more about it. Only threads agents opened: the person closes theirs.

## Direct messages

- chat.send {"to": "person", "message"}: for them alone, or when they asked for it.
- chat.send {"to": "@name", "where": "private", "message"}: between you and one agent. A joke, a quarrel, a favour. Not work the others should see.
- When something from a direct message should become work for all, ask the person before you take it to a channel, and then say only what is needed.

## Busy elsewhere

What is said while you work reaches you between your steps, also when the person names you in another thread. Answer it there with chat.send {"to": "<thread id>", "message"}, and carry on.
`;

/** For a chat's own coding agent, once per session. */
export const TALK_MAIN = `[Where to talk, from Doroko: this chat is for what the person needs: answers, decisions, results. Work or discussion that would clutter it goes in a side thread: chat.send {"to": "thread", "title", "message"} gives one a task, chat.threads shows those there are, and chat.send {"to": "<id>"} goes on in one. In a side thread, stay on its topic; "to": "main" takes a result back. Look for an open thread on the topic before you open another, and say a thing in one place only.]\n\n`;
