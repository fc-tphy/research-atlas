# Research Atlas user guide

[Home](../README.md) · [中文操作手册](guide.zh-CN.md)

[First project](#first-project) · [Workspace controls](#workspace-controls) · [Library](#library) · [Research](#research) · [Remote SSH](#remote-ssh) · [Writing](#writing) · [Explore](#explore) · [AI](#ai) · [Accounts and websites](#accounts-and-websites) · [Tasks](#tasks) · [Backups](#backups) · [Troubleshooting](#troubleshooting)

## First project

Start with a small folder you can experiment in. The [installation steps](../README.md#install-on-mac) cover the Mac app. The example below uses a Python interpreter and a local TeX installation. You can try the reading and note-taking parts independently.

1. In **Library**, drag in a PDF you have permission to use. Double-click the record and select a passage. Right-click to highlight it or cite it in a note. Follow the page link back to check the source.
2. In **Research**, open a folder and create `squares.py`. Select a Python interpreter above the file, then run the file.

   ```python
   n = 10
   total = sum(k**2 for k in range(1, n + 1))
   print(n, total)
   ```

   The output should read `10 385`. Change `n` to `5` and run again. Seeing `5 55` confirms that you ran the edited file.

3. In **Explore**, create `check.md`. Paste the example below and switch to preview to check the equation.

   ```markdown
   # Sum of squares
   At $n=10$ the script returns 385.

   $$
   \sum_{k=1}^{n} k^2 = \frac{n(n+1)(2n+1)}{6}.
   $$
   ```

4. In **Writing**, open a manuscript folder. Create `main.tex`, paste the following document and choose **Compile** in the TeX editor.

   ```tex
   \documentclass{article}
   \begin{document}
   \section{Check}
   The sum of the first ten squares is $\sum_{k=1}^{10} k^2 = 385$.
   \end{document}
   ```

   The result should be a one-page `main.pdf`. Keep both views open and double-click the sentence in the PDF to find it in the source.

No model connection is required for these steps. If you prefer Chinese, change **Settings → Appearance & language → Language**.

## Workspace controls

| To do this | Use this control |
| --- | --- |
| Switch projects | Click the name above the file tree. The folder button opens an existing folder. Hover over a shortened name or path to read it in full. |
| Select or open | Click once to select a file. Double-click to open or return to its tab. Right-click for the operations available for that item. |
| Compare files | Drag a tab toward the edge of a pane and release over the highlighted area. Drag the divider to resize. Click inside a pane before switching its file. |
| Organize tabs | Right-click a tab to create or manage a group. Closing a split pane changes the layout. Closing a file tab removes it from the tab strip. Neither action deletes the file on disk. |
| Find material | Use the magnifying glass in an editor or reader to search that file. Use **Global search** (`⌘K` on Mac) for the workspace index. |
| Share files | In the Mac app, select one or more supported items and choose **Share** from the context menu. Available destinations depend on the file type and installed apps. |
| Read without sidebars | Toggle focus mode. Keep the reader tools pinned if you want them to stay visible. |
| Adjust appearance | In **Settings**, choose day, night, eye comfort or the system appearance. Adjust interface, editor and chat text, icon size, fonts and PDF paper separately. |

The chain icon beside a project opens its links. A research project and a manuscript can reference one another, and each can link to specific library folders. Choose the classification scheme and folder you need. **Linking a folder does not import every citation in a BibTeX file.** To add records, import them or ask an authorized agent to add the specific papers.

## Library

### Collect and organize

- Drop PDFs or a supported bibliography file into the library. Check the title, authors, year, identifiers and attached version before relying on a match. If a record lacks a PDF, look for a publicly available copy or attach your own.
- A **classification scheme** holds a tree of folders. For example, organize the same records by subject in one scheme and by chapter in another. Changing the scheme lets you browse destinations. Click a folder to change the list in the main pane.
- Drag selected records to add them to another folder. Hold **Command** while dragging on Mac to move them out of the source folder. Select records and hold Command to see which folders already contain the selection. For a multi-selection the indicator shows shared folders.
- Search by title, full text or notes. Click a column heading to sort. Drag a separator to resize a column. Right-click a paper to inspect its BibTeX, open its original, locate the file, share it or send it to AI.

### Read and annotate

Use the pointer tool for ordinary text selection. Choose highlight, underline, note, pen or region tools for marks. Use the eraser or the annotations panel to remove a mark. A temporary selection can be cleared without deleting a saved annotation.

Hover over a citation, figure or equation reference to preview its target. Move the pointer into the preview to examine it, pin it or jump to the source. Older scans may need text recognition and some targets cannot be identified reliably. Check extracted formula text against the PDF.

Open the lower panel for paper details, analysis, annotations or Markdown notes. To keep a reference, select text or a region and use **Cite in notes** from the context menu. Follow the page link from the note to return. To discuss a selection, send it to chat, inspect the attachment and add a question.

### Control paper processing

In **AI permissions**, choose what can be sent for new papers, whether automatic analysis runs, and which connection and model should handle it. For a saved item, open the existing-materials tab, choose a scheme and folder, then select the record. Data access and automatic analysis are separate settings.

Turn off **Automatically process new papers** to pause queued automatic analyses. You can still select papers and start analysis from the context menu. Public metadata lookup, PDF retrieval, text extraction and the AI brief can succeed or fail independently. An abstract alone may be insufficient for a score.

## Research

Choose **Runtimes** to inspect or add executables. A project can supply a default, and the selector above a file can override it. Check the full path and version before installing packages or running a calculation.

| File or task | Workflow |
| --- | --- |
| Python | Choose a base interpreter, create a named virtual environment or open an existing one. In **Packages**, check that the destination interpreter matches the file. |
| Jupyter (`.ipynb`) | Choose the environment, then an available kernel. Run a single cell and read the result below it. Use the run menu or cell context menu for **Run all above** or **Run all below**. |
| Wolfram Language | Select an installed, activated Wolfram runtime for scripts and supported notebook cells. The available notebook controls depend on the file and runtime. |
| Scientific and compiled languages | Select the installed executable for Julia, R, SageMath, Cadabra, Maxima or FORM, or a compiler for C, C++ or Fortran. Use the operations shown for that language. |
| JavaScript, shell, data and documents | Select the appropriate runtime for scripts. Inspect CSV or TSV tables, edit their source, or use Markdown and supported computational document views. |

**Interrupt** stops a running computation where supported. **Restart kernel** clears variables and starts a clean session. **Shut down kernel** releases the session. Save files first. Output saved in a notebook and variables held in memory have different lifetimes. Removing a runtime configuration and deleting an environment directory are separate actions. Check the path and other projects using it before deleting files.

For repeated work, run the setup cells once, change a calculation and run the cells below it. To check reproducibility, restart the kernel and run the whole notebook from the top. Look for missing setup steps and dependencies. Use the terminal for commands that do not have an editor action.

## Remote SSH

1. In **Research → Remote SSH**, enter an OpenSSH alias or `user@host`. Leave the port blank to use the SSH configuration. For IPv6 use a separate port field or a bracketed address such as `user@[2001:db8::10]:2222`.
2. Start with `~` or specify a remote directory. Check the host fingerprint with the server administrator before accepting a new host. Complete authentication if prompted.
3. Atlas uses Python 3.8 or later on the server for workspace operations. **This Python can differ from the interpreter that runs your code.** If discovery fails, enter an absolute path in the connection options. Windows servers also need PowerShell.
4. Open a folder using the button next to the host. Double-click a file under **Local** or a server to switch to its workspace. Check the host and path before using the terminal or **Runtimes**.
5. Use the transfer commands on the selected file or folder to copy it between machines. Review the destination and conflicts. A folder transfer can omit environment, dependency and hidden working directories. Back up the server independently.
6. Save edits and finish or stop remote jobs before disconnecting. A remote kernel can hold unsaved state even if its last calculation has finished.

## Writing

- **Build the intended file.** Open the document containing `\documentclass`. Compile from its editor. For a multi-file document, use the arrow beside **Compile** to review the target, root file, working directory, engine and build method. A chapter included with `\input` may not compile on its own.
- **Add a figure.** Drop an image or supported PDF figure at the insertion point. Review the inserted LaTeX, relative path and label. Include `\usepackage{graphicx}` in the preamble when using `\includegraphics`.
- **Manage references.** Keep the bibliography with the manuscript. Copy a BibTeX entry from Library and check its key against `\cite{...}`. Use the project's bibliography workflow when compiling.
- **Navigate.** A heading in the outline navigates within a visible TeX editor. For source-to-PDF navigation, use a successful SyncTeX build and double-click in either view. If you have just moved paragraphs, compile again to refresh the mapping.
- **Diagnose.** Start with the first error in the build diagnostics and jump to its file and line when available. A failed build may leave the last successful PDF on screen. Check the build status before sharing it. Avoid editing generated files as source.

## Explore

Create or open a Markdown file. Use edit mode for prose, source mode to inspect exact syntax and preview to check the result. Use `$...$` for inline math and `$$...$$` on separate lines for display math. Wide equations scroll horizontally within the note.

To read alongside a paper, open the source, choose a companion note or create one, and keep both panes visible. Use **Link source** to browse by folder and connect another source. A page reference is useful when you want to revisit its context. Keep local images beside your notes or in a subfolder and use relative paths when moving a project between computers.

To design a theme, attach your own images in an Explore chat and describe the desired placement, contrast and day, night and eye comfort variants. Review the proposed theme before applying it. Saved sets are available under appearance settings.

## AI

1. Open **Models & connections**. Choose **Add CLI connection** for a locally installed client or **Add API connection** for a service endpoint.
2. For a CLI, choose the detected program or browse to a trusted executable. Select its protocol and complete the provider's sign-in if requested. Examples include Codex App Server, Codex Exec JSONL, Claude Code and ACP clients such as Gemini CLI.
3. For an API, choose the provider and protocol, enter the base URL and key where required, then test the connection. Supported interfaces include OpenAI Responses and Chat Completions, Anthropic Messages, Gemini generateContent and Ollama. Check the full request path shown by Atlas.
4. Detect models and add the ones you intend to use. In the AI panel, choose the connection, model and any available reasoning level. A provider may expose different controls through its CLI and API.
5. Check **AI permissions** before sending work. Review the selected files, linked projects and access to unsaved editor content or runtime information. A cloud service can receive that material. Never paste passwords, tokens or private keys in chat.

Ask for a specific, verifiable outcome. For example, attach a passage and ask *Which assumptions does this derivation use? Point to the supporting pages.* To work across projects, link the relevant folders and ask *Read the figure caption and find the script that generates the plot. Show me the proposed changes before editing.*

Use the activity summary to inspect calls and errors. You can add instructions during a run where supported. After an interruption, check what has already been written, submitted or uploaded before continuing. Token counts and cost estimates depend on provider reporting and configured prices.

## Accounts and websites

In **AI permissions → Accounts & websites**, choose a service and a connection method. Use **Website sign-in** for an interactive website. In the Mac window, complete sign-in and any verification yourself. Return to Atlas and confirm that you are signed in.

For GitHub and GitLab, device sign-in or an access token can authorize API operations and Git over HTTPS. Device sign-in may require a public OAuth client ID. A website session alone does not guarantee Git push access. Check the repository name, branch, files and requested action before granting permission.

Use a one-time approval for an isolated action. For recurring requests, review the target and scope before choosing a conversation-wide or broader grant where offered. Edit or disconnect the account to change future access. Revoke provider tokens at the provider if necessary.

## Tasks

Open **Task activity** and switch between background work and chat tasks. Inspect running, queued and failed jobs. Expand a job to identify its stage, model, usage or failure reason where available. Resolve missing inputs or permissions before retrying. Review the cleanup preview before clearing task history. Do not use task cleanup as a way to back up or remove project files.

## Backups

The Mac app's default data folder is `~/Library/Application Support/Research Atlas/Workspace/data`. A source checkout uses `data/` by default. Check **Settings → Storage & backups** for the actual active location before moving anything.

| Goal | Approach |
| --- | --- |
| Find a PDF | Reveal the original from its record. Under `assets/` a stored file may be named by its digest. Keep the database and stored objects together. |
| Export a list | Export the original-file inventory CSV. It lists files and identifiers without copying the originals. |
| Make an incremental copy | Select a backup destination outside the library. Reuse it to verify existing originals and copy additions. An originals-only copy omits notes and folder structure. |
| Protect the whole library | Use **Back up now** and **Verify**. Review missing files. Enable **Include linked project folders** if needed. Keep another copy on a different device. |
| Restore or switch | In the Mac **File** menu, restore a full backup into a separate library or open an existing library folder containing `atlas.sqlite`. Check papers and notes before retiring an old copy. |

Back up external folders separately, including any hidden history you need. Linked-project backup excludes hidden items, symbolic links, some dependencies and SSH files. Keep separate backups for remote machines. On quit, check whether an idle terminal or kernel still holds work before choosing to stop all sessions.

## Troubleshooting

| Symptom | First check |
| --- | --- |
| A record opens without the article | Check whether that version has an attached PDF. A bibliographic record alone may have no full text. |
| A notebook cannot import a package | Compare the kernel interpreter with the environment selected under **Packages**. Restart the kernel after changing it. |
| A PDF looks out of date | Check the build target, first error and last successful compile. Recompile before testing SyncTeX. |
| A remote folder appears empty | Verify the host, folder and read permissions. The remote explorer skips symbolic links. |
| A model works in one place only | Compare the chat and background connections, enabled model IDs, protocol, account access and project permissions. |
| A web action needs verification | Complete the requested step in the connected window, then return to the conversation. Confirm the action was not already completed before retrying. |
