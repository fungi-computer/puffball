# @fungi.computer/puffball

## 0.31.2

### Patch Changes

- Updated dependencies
  - @fungi.computer/cairn@0.1.4
  - @fungi.computer/watchdog@0.6.1

## 0.31.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.6.0

## 0.31.0

### Minor Changes

- Changes since 0.30.9:

  - fix(puffball): preserve line-oriented fresh catalog DDL
  - fix(billing): preserve owner intent and readable return history
  - feat(billing): return the latest paid month of a Site pack

## 0.30.9

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.5.3

## 0.30.8

### Patch Changes

- Changes since 0.30.7:

  - fix(prints): preserve stored video and verify generated ancestry

## 0.30.7

### Patch Changes

- Changes since 0.30.6:

  - fix(sites): refuse a publication whose files moved or may be unsaved

## 0.30.6

### Patch Changes

- Changes since 0.30.5:

  - fix(sites): repair reviewed faults in current-file publication checks

## 0.30.5

### Patch Changes

- Changes since 0.30.4:

  - fix(hub): name the Workflow in a push-loop notice and repeat it daily
  - fix(hub): close the gaps in Workflow pushes to Bonsai

## 0.30.4

### Patch Changes

- Changes since 0.30.3:

  - fix(hub): let workflows only read Bonsai repositories for now

## 0.30.3

### Patch Changes

- Changes since 0.30.2:

  - fix(oyster): let a background sync run while a team stays busy

## 0.30.2

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.5.2

## 0.30.1

### Patch Changes

- Changes since 0.30.0:

  - fix(hub): tell a visitor leaving from the host ending a request
  - fix(hub): name a visitor leaving and a failed instructions read

## 0.30.0

### Minor Changes

- Changes since 0.29.1:

  - fix(hub): never let an App nobody chose take a job another App asks for
  - fix(hub): give a job one holder that settings and calls agree on
  - feat(apps): ask for the job an App does, not for our App by name

## 0.29.1

### Patch Changes

- Changes since 0.29.0:

  - fix(oyster): enforce a key's repository scope by what a release holds, not
    its app id
  - fix(puffball): document the unpublished names and the unchanged marker
  - fix(sites): never call an unpublished name a site, or a clean refusal a
    maybe

- Updated dependencies
  - @fungi.computer/gills@0.4.3

## 0.29.0

### Minor Changes

- Changes since 0.28.0:

  - fix(hub): list a Team's Sites to an operator without its members' own pages
  - fix(hub): take a suspended Team's Sites offline and alert on day-one abuse
  - fix(hub): keep a member's page through approvals, and say when a chat can't
  - fix(puffball): leave a page alone that its member just kept to themselves
  - fix(publisher): keep who may open a page when an update does not say
  - fix(readmes): drop internal notes and narrow two claims
  - fix(readmes): commands that work and claims that are true
  - fix(puffball): let running looks end before a refusal
  - fix(puffball): let an App fill the role for pages
  - fix(hub): settle the Manage Computers checks and regenerate the docs
  - perf(puffball): keep verified app files between reads
  - feat(pages): let whoever asked for a page keep it to themselves
  - fix(marketplace): end open checkouts of an app nobody can get any more
  - feat(hub): let an operator close a reported Site
  - fix(shed): ask for Manage Computers before changing a Computer's internet
  - feat(apps): let an App create a project beside its other calls
  - feat(apps): let an App take in pushes beside its other calls
  - feat(apps): fork an app from the desktop and the bazaar
  - fix(puffball): fix the Cairn link in the README
  - perf(puffball): read an install record and its release check in one
    statement
  - feat(marketplace): let a team list an app made from a project
  - fix(repository): describe the Settings permission in the package references
  - perf(sites): store and check the files of a Site side by side
  - fix(puffball): list the page versions' files in the packed package
  - feat(puffball): let large pages take turns across a host's isolates
  - fix(hub): find an App's files by their real names at its plain address
  - fix(hub): show pages from before versions and forget ended views
  - fix(puffball): tell a static version of a Site from a Worker
  - feat(hub): keep an App's plain address in the address bar
  - fix(hub): drop the refusal for a number of addresses that no longer exists
  - feat(hub): open one version of a page to one member's App window
  - feat(sites): count public Sites and new App addresses without credit
  - feat(puffball): number every version of a Site and remember who made it
  - feat(agar): give Apps a typed contract for a Team's pages
  - fix(hub): close an address that a running publication opens after the
    removal
  - feat(hub): open an App at its plain address and take it offline
  - feat(hub): give an installed App a public address from App releases
  - fix(sites): retry a failed month and show the price a card had
  - feat(sites): charge extra sites to credit
  - feat(hub): make Settings an App with its own team.settings capability
  - feat(apps): add installed fork actions to tourtois and bazaar

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/cairn@0.1.3
  - @fungi.computer/watchdog@0.5.1

## 0.28.0

### Minor Changes

- Changes since 0.27.0:

  - fix(trellis): say why a webhook change was refused
  - fix(oyster): tell a package.json's text from a too large one
  - feat(bonsai): read a project's build on merge from the Hub
  - fix(hub): let a project's App answer reach Bonsai
  - fix(sites): say minutes, not a minute, while old Site files are removed
  - fix(tourtois): leave Zod's language files out of the backend
  - feat(hub): make a Bonsai project an App of the Team
  - feat(hub): build, check and install what is merged to main
  - feat(publisher): register an App from a Team's own project
  - fix(hub): keep trying a push its App could not take in, and say so
  - fix(apps): run members' saved work and git pushes for hosted apps
  - fix(sites): limit one visitor's made-up files and hear of new credit in
    seconds
  - feat(sites): include 5 sites without Pro and 20 with it
  - fix(sites): keep a public site's files for a minute and limit each site
    alone
  - fix(sites): remove a version's list of files only after its files
  - fix(sites): make every clean-up of a deleted Site get further
  - fix(sites): let one attempt at a time remove a deleted Site's files
  - feat(sites): remove a deleted Site's files after seven days
  - fix(puffball): erase a Team however many versions the catalog holds
  - fix(sites): a closed site leaves the browser too
  - feat(sites): open team-only sites on their own address
  - feat(sites): name the team when an operator closes a site
  - feat(sites): let an operator close a site by its address
  - feat(sites): give every site an address of its own
  - feat(trellis): receive signed workflow webhooks

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.5.0

## 0.27.0

### Minor Changes

- Changes since 0.26.15:

  - fix(hub): show a desktop file's catalog outage as a failure
  - perf(hub): read a desktop's file list once, not for every file
  - fix(sites): go live and decide who can open a site in one step
  - fix(files): stream uploads and Site files, and keep a paid Site open
  - fix(hub): take over a shared boot check when its Hub is gone
  - fix(sites): open a private site only once its new version is live
  - feat(agar): let an app ask to read the team's billing
  - feat(hub): let an admin take over an Agent whose maker left the Team
  - fix(sites): say that a deleted site's name stays closed
  - fix(sites): publish a build folder .gitignore hides and name a refused file
  - fix(sites): name a team-only site and ask before opening it up

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.4.5

## 0.26.15

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.4.4

## 0.26.14

### Patch Changes

- Changes since 0.26.13:

  - fix(agar): keep the Inbox readable when it holds a row of an unknown kind
  - fix(agar): show a conversation whose state this App does not know
  - fix: declare erasure checker inputs and packed docs
  - fix: keep erasing teams suspended and alert operators

## 0.26.13

### Patch Changes

- Changes since 0.26.12:

  - fix(puffball): clear fork recovery before the team wipe
  - fix(puffball): erase shared files and pending forks
  - fix(puffball): erase team-owned repository forks

## 0.26.12

### Patch Changes

- Changes since 0.26.11:

  - fix(puffball): erase boot rows before app releases

## 0.26.11

### Patch Changes

- Changes since 0.26.10:

  - fix(puffball): enforce safety holds on public asset delivery

## 0.26.10

### Patch Changes

- Republish current source after an earlier publication advanced npm beyond the
  source version.
- Changes since 0.26.8:

  - fix(puffball): keep the member lane builder internal and list it in the
    package manifest
  - fix(puffball): refuse background lanes by member id, not lane text

## 0.26.8

### Patch Changes

- @fungi.computer/watchdog@0.4.3

## 0.26.7

### Patch Changes

- Changes since 0.26.6:

  - fix(tooling): pack each package once for every stranger proof

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/cairn@0.1.2
  - @fungi.computer/gills@0.4.2
  - @fungi.computer/watchdog@0.4.2

## 0.26.6

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.4.1

## 0.26.5

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.4.0

## 0.26.4

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.2.9

## 0.26.3

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.2.8

## 0.26.2

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.2.7

## 0.26.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.2.6

## 0.26.0

### Minor Changes

- Changes since 0.25.3:

  - fix(agar): an App copies in its own frame and proves the press behind a save
  - fix(puffball): keep hidden and direction characters out of App names
  - fix(apps): keep fork source private and recheck copy provenance
  - fix(apps): validate fork privacy and release provenance
  - feat(apps): fork installed apps through one source owner

### Patch Changes

- Updated dependencies
  - @fungi.computer/gills@0.4.1
  - @fungi.computer/watchdog@0.2.5

## 0.25.3

### Patch Changes

- Changes since 0.25.2:

  - fix(approvals): everyday capabilities run unasked under Full access
  - fix(approvals): required per-capability Full access decision, Oyster
    human-only
  - fix(approvals): truthful Full access, audit, human-only methods

## 0.25.2

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.2.4

## 0.25.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.2.3

## 0.25.0

### Minor Changes

- Changes since 0.24.0:

  - fix(media): release refused assemblies and preserve voice facts
  - feat(prints): assemble character dialogue with retained media

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.2.2

## 0.24.0

### Minor Changes

- Changes since 0.23.1:

  - feat(darkroom): retain team preset voices behind shared media hosts

## 0.23.1

### Patch Changes

- Changes since 0.23.0:

  - fix(apps): finish owner-approved agent publishing

## 0.23.0

### Minor Changes

- Changes since 0.22.7:

  - feat(sites): enable team-only publication and visibility
  - feat(sites): open team-only sites through live member admission
  - fix(sites): retain private selections through worker invocation admission
  - feat(sites): admit private sites with short-lived ed25519 grants

## 0.22.7

### Patch Changes

- Changes since 0.22.6:

  - fix(hub): keep abandonment classification out of browser bundles
  - fix(hub): require storage provenance for abandonment
  - fix(hub): log abandoned requests once at info

## 0.22.6

### Patch Changes

- Changes since 0.22.5:

  - fix(hub): say why an Agent's site publish was denied

## 0.22.5

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.2.1

## 0.22.4

### Patch Changes

- Changes since 0.22.3:

  - fix(hub): confine the early first read to the shell and bound its wait
  - perf(hub): start a shell's declared first read when its lease is prepared

## 0.22.3

### Patch Changes

- Changes since 0.22.2:

  - fix(inkcap): ask for command access in place when git changes are refused

## 0.22.2

### Patch Changes

- Changes since 0.22.1:

  - fix(repository): count Effect.try catches that return a bare call
  - fix(repository): count Effect.try catches and bare mapper calls, keep
    secrets out of causes
  - fix(hub): log a rejected input's failing paths and issue codes
  - perf(puffball): scope authority transition lookups to matching surfaces

- Updated dependencies
  - @fungi.computer/watchdog@0.2.0

## 0.22.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.1.9

## 0.22.0

### Minor Changes

- Changes since 0.21.1:

  - feat(puffball): let an App backend remove a file through COMPUTER
  - fix(shed): gate New Computer as its own App permission

## 0.21.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.1.8

## 0.21.0

### Minor Changes

- Changes since 0.20.0:

  - fix(tracker): require consent for provisioned issue-index reads
  - feat(tracker): expose member-admitted issue index reads
  - fix(composer): refuse scoped keys on unsupported bonsai releases
  - feat(tracker): record provider-confirmed human pushes
  - feat(oyster): restrict keys to their repositories and changes

## 0.20.0

### Minor Changes

- Changes since 0.19.0:

  - fix(apps): guard absent shell authority before mounting
  - feat(apps): require an approved shell role for full access

## 0.19.0

### Minor Changes

- Changes since 0.18.4:

  - feat(bonsai): expose owner build observations

## 0.18.4

### Patch Changes

- Changes since 0.18.3:

  - perf(puffball): cache versioned public app code

## 0.18.3

### Patch Changes

- Changes since 0.18.2:

  - fix(puffball): read each failure fact on its own so one hostile getter costs
    only that fact
  - fix(puffball): restore app-method-runtime exactly as it was before the pure
    marks
  - fix(puffball): drop the pure marks that save no bytes, and lower Prints'
    budget
  - fix(agar): mark contract construction pure so unused schemas drop from App
    backends

## 0.18.2

### Patch Changes

- Changes since 0.18.1:

  - fix(puffball): regenerate failure-facts docs and satisfy the void-expression
    lint
  - fix(puffball): describeFailureChain never throws, builds its header the
    built-in way and bounds name

## 0.18.1

### Patch Changes

- Changes since 0.18.0:

  - fix(puffball): import zod as a namespace in failure-facts so Apps tree-shake
    its locales
  - fix(hub): one failure decoder for hub and puffball, no frame from a message
  - fix(hub): name a bare failure by class, code and frame, and report storage
    faults

## 0.18.0

### Minor Changes

- Changes since 0.17.0:

  - feat(sites): count page views and bind the App Host limits
  - feat(sites): cap and throttle public Site traffic

## 0.17.0

### Minor Changes

- Changes since 0.16.0:

  - feat(hub): push an Agent's name and avatar changes on the Inbox feed

## 0.16.0

### Minor Changes

- Changes since 0.15.2:

  - fix(sites): close lifecycle and HTTP delivery gaps
  - feat(sites): serve promoted public and unlisted Sites
  - fix(sites): bound capture and check quota before uploads
  - feat(sites): capture Computer output as immutable App Releases

## 0.15.2

### Patch Changes

- Changes since 0.15.1:

  - fix(deps): update the Cloudflare Vitest plugin to the release that exits
    cleanly

- Updated dependencies
  - @fungi.computer/cairn@0.1.1
  - @fungi.computer/watchdog@0.1.7

## 0.15.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.1.6

## 0.15.0

### Minor Changes

- Changes since 0.14.0:

  - fix(agar): reject invisible label characters and drop the unbacked undo
    claim
  - feat(agar): approval cards read a method's own short label
  - fix(hub): refuse a widget placement that cannot work before asking anyone to
    approve it

## 0.14.0

### Minor Changes

- Changes since 0.13.1:

  - feat(agar): add the agent.extensions capability for attaching hosted
    extensions

## 0.13.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.1.5

## 0.13.0

### Minor Changes

- Changes since 0.12.0:

  - feat(agar): add the agent.stop capability for stop all

## 0.12.0

### Minor Changes

- Changes since 0.11.0:

  - fix(apps): bound Region sockets, messages, sends and wakes
  - fix(apps): keep the Region grammar and host off App backend bundles
  - fix(apps): satisfy lint and type surfaces for the Region profile
  - feat(puffball): reserve the onRegion entry on every host
  - feat(oyster): supervise App Region sockets and wakes natively
  - feat(puffball): accept the region backend runtime profile

## 0.11.0

### Minor Changes

- Changes since 0.10.0:

  - fix(puffball): name the stored declaration's encoded shape inline
  - fix(gills): decode stored Releases that predate Gill views as rows
  - feat(gills): declare surface Gills beside row Gills

### Patch Changes

- Updated dependencies
  - @fungi.computer/gills@0.4.0

## 0.10.0

### Minor Changes

- Changes since 0.9.1:

  - feat(apps): require one host-derived caller scope

## 0.9.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.1.4

## 0.9.0

### Minor Changes

- Changes since 0.8.0:

  - feat(oyster): app callers carry owner, admin or member from the shared role
  - feat(oyster): carry the shared TeamRole through Apps and Oyster

## 0.8.0

### Minor Changes

- Changes since 0.7.0:

  - feat(inkcap): review everything the Agent changed in one Changes view

## 0.7.0

### Minor Changes

- Changes since 0.6.0:

  - feat(apps): let App backends create folders on the Computer (COMPUTER.mkdir)
  - fix(hub): keep App Computer mkdir beside move after merging integration

## 0.6.0

### Minor Changes

- Changes since 0.5.5:

  - feat(computer): add the files.move operation
  - fix(hub): run boot checks unguarded when the catalog lacks the slot table
  - fix(hub): one boot check per App Release across concurrent asks
  - feat(oyster): give each Agent standing owner instructions, set from Grove

## 0.5.5

### Patch Changes

- Updated dependencies
  - @fungi.computer/gills@0.3.0

## 0.5.4

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.1.3

## 0.5.3

### Patch Changes

- Updated dependencies
  - @fungi.computer/watchdog@0.1.2

## 0.5.2

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @fungi.computer/gills@0.2.2
  - @fungi.computer/watchdog@0.1.1

## 0.5.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/gills@0.2.1

## 0.5.0

### Minor Changes

- Changes since 0.4.0:

  - feat(prints): share one Print with a public, read-only link

## 0.4.0

### Minor Changes

- Changes since 0.3.0:

  - feat(schedules): resume paused schedules through native owners

## 0.3.0

### Minor Changes

- Changes since 0.2.0:

  - feat(oyster): expose retained Agent schedule controls
  - fix(forage): retain load-on-request App catalogs on current Integration
  - fix(oyster)!: remove owner consent for anonymous App methods
  - feat(workflows): pause schedules and page installation reads

## 0.2.0

### Minor Changes

- Changes since 0.1.0:

  - feat(stranger): typecheck each public entry in its own environment
  - refactor(apps): remove public Workflow Git credential issuance
  - fix(hub): record only definitive boot outcomes; state the shared-result
    conditions
  - docs(puffball): document the boot capability rows owner
  - feat(puffball): short-lived boot capability leases in the catalog D1
  - test(puffball): red - short-lived boot capability leases in the catalog
  - feat(puffball,hub): one boot result per Release and check version
  - test(hub,puffball): red - one boot result per Release and check version
  - fix(stranger): register Computer and complete Puffball closure
  - feat(approvals): checkpoint native consent and clean-break consumers
  - refactor: move repository installation into Workflow nodes
  - docs(shell): synchronize checked API output on integration base
  - feat(tui): isolate independent leader and Grove bundle
  - feat(bonsai): add repository App registration method and settings action
  - feat(oyster): public release 0.2.0

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/cairn@0.1.0
  - @fungi.computer/gills@0.2.0
  - @fungi.computer/watchdog@0.1.0

## 0.1.0

### Minor Changes

- Changes since 0.0.2:

  - feat(agents): make the avatar a property of the Agent, not the conversation
  - perf(puffball): build schemas on first use, not at import
  - feat(agar): let App methods declare how a finished call reads
  - feat(oyster): public release 0.1.0

### Patch Changes

- Updated dependencies
  - @fungi.computer/gills@0.1.0

## 0.0.2

### Patch Changes

- Changes since 0.0.1:

  - fix(puffball,bonsai): grant the build status, select and fork operations

## 0.0.1

### Patch Changes

- Inaugural public release of @fungi.computer/puffball.
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @fungi.computer/cairn@0.0.1
  - @fungi.computer/gills@0.0.1
  - @fungi.computer/watchdog@0.0.1
