# The chromectl manifesto

- **One job: act on the Chrome session you already use.** Provide a small local CLI for listing and acting on tabs. Leave search, ranking and the graphical palette to Cue.

- **Use the browser’s supported APIs.** Use a small Manifest V3 extension and native messaging. No debugger, webpage scripts, remote ports or separate daemon.

- **Keep targets unambiguous.** A live tab belongs to one profile connection. If the tab or connection is gone, say so. Never substitute another tab with the same number.

- **Make the CLI scriptable.** Keep JSON stable, return explicit errors and finish within a deadline. A slow profile must not hide results from a working one.

- **Expose only what the action needs.** Keep tab data local and out of persistent logs. No screenshots, page contents or extra permissions just to make a preview nicer.

- **Keep installation small.** Ship one Rust executable for the CLI and host, plus a version-matched unpacked extension installed per user. No root install or Chrome Web Store requirement for v1.
