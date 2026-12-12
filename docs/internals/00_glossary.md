# Glossary

Shared vocabulary across T3 Code. Architecture and lifecycle constraints belong in the
[architecture](./01_architecture.md).

## Workspace and conversation

| Term           | Meaning                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------- |
| Environment    | One running server and the machine, credentials, workspace access, and state it owns.             |
| Client         | A web, desktop, or mobile UI connected to an environment. The desktop app can also host a server. |
| Project        | An environment-local workspace record rooted at a directory.                                      |
| Workspace root | The project's base filesystem directory on the environment.                                       |
| Worktree       | A separate Git checkout a thread can use instead of the project's main checkout.                  |
| Thread         | The durable conversation and work history for a project. Survives provider process exits.         |
| Turn           | One user-to-agent cycle (a run). Provider work can end before checkpoint and diff work settles.   |
| T3 home        | The base data directory. Runtime state normally lives under its `userdata` directory.             |

## Orchestration

| Term                    | Meaning                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| Command                 | A request to change domain state. Accepting it means intent committed, not that side effects finished.    |
| Event                   | A persisted fact produced by a command.                                                                   |
| Orchestrator            | The service that serializes commands and decides their events from current state, without I/O.            |
| Projection / read model | A persisted view of current state, committed in the same transaction as the events that change it.        |
| Command receipt         | A durable record of a command's result, used to make retries idempotent.                                  |
| Outbox effect           | Side-effect intent committed with the events, such as starting a provider turn or capturing a checkpoint. |
| Effect worker           | The worker that runs outbox effects after commit and feeds their results back as commands.                |

## Providers and checkpoints

| Term              | Meaning                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| Provider          | The agent runtime T3 Code controls, such as Codex or Claude Code.                                            |
| Driver            | The integration for a provider kind.                                                                         |
| Provider instance | One configured provider, with its own settings and lifecycle. Multiple instances can use the same driver.    |
| Adapter           | The boundary translating a provider's native protocol into T3 Code operations and events.                    |
| Session           | The provider runtime attached to a thread. A session can be stopped and resumed without deleting the thread. |
| Runtime mode      | The thread's permission policy. See [permission modes](../user/permission-modes.md).                         |
| Interaction mode  | How the agent approaches the task, such as planning. Separate from permission policy.                        |
| Checkpoint        | A saved workspace state used for diffs and restore, stored as a hidden Git ref.                              |

## Plana

In Plana, **project** means the work an organization undertakes. A property company might call it **Projekt**
and a permit office **Ärende**. Say **T3 workspace** when you mean the
[Project](#workspace-and-conversation) where the agent runs.

In the Executor interface, a `case` represents a **Plana project** and a `desk` groups records
within an app. Neither term introduces a project type for users.

| Term                        | Meaning                                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Organization (Organisation) | The group whose members share **Plana projects**, files and apps. Use _customer_ for the commercial relationship with Plana.                                                         |
| Plana project (Projekt)     | A piece of work visible to everyone in the **organization**, with files, **apps** and linked **chats**. It can start empty and link to any number of **properties**, including none. |
| Property (Fastighet)        | A real estate record, such as Fålhagen 12:3. It can be linked to several **Plana projects** or none.                                                                                 |
| Product agent               | The assistant people use inside Plana to work on their projects and answer questions.                                                                                                |
| Coding agent                | An assistant that helps developers build and maintain Plana.                                                                                                                         |
| Chat (Chatt)                | A conversation, private by default, called a **thread** in T3. It can belong to a **Plana project** or stand on its own.                                                             |
| Shared chat                 | A live **chat** its owner has explicitly shared with a colleague. The colleague can follow the conversation and propose messages for the owner to approve.                           |
| Project file                | A file saved to a **Plana project** and visible to everyone in the **organization**.                                                                                                 |
| Chat attachment             | A file attached to a message in a **chat**. A **project link** alone does not make it a **project file**.                                                                            |
| Project link                | The lasting connection between a **chat** and its **Plana project**. A link alone grants no one else access to the chat.                                                             |
| App                         | A set of tools and data for a task, such as managing properties. One app can offer many **pages**.                                                                                   |
| Page (Sida)                 | A view supplied by an **app**, such as the details of one **property**.                                                                                                              |
| App selection               | What a person picks in an **app** to share in a message. Selecting a **property** leaves the chat's **project link** unchanged.                                                      |
| Context chip                | The removable label in the message box that represents an attachment, such as an **app selection**.                                                                                  |
| Organization bot            | The Executor account shared by members of an **organization**. The **product agent** can use this account in a **chat**.                                                             |
| T3 workspace (T3 Project)   | The workspace where the **product agent** runs. **Chats** about different **Plana projects** can use the same workspace.                                                             |
