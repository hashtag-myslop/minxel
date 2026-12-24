minxel.

a palette-based digital painting program

The goal is to revive/rewrite a project from several years ago. These were made for a class and then continued as a self-teaching excercise. I don't want to directly continue them as they're very patched together from random bits of my self-teaching and thus structurally unsound, but I include them as a reference for the design philosophy of the project. both were dropped in the middle of some kind of refactor or feature implementation, and are incomplete.

github.com/cyan-oj/minxel - standalone web painter
github.com/cyan-oj/Paintbunny - oekaki-type website that used a simplified verison of the painter

# Core Features

palletized color - limited, modular color palettes and the ability to change the image by modifying the palette are core to the design.

per-layer history - rather than a single giant history file covering all layers, history is stored per layer, and history-affecting actions like undo/redo only impact the active layer. this is a big break from convention but I've found I like it a lot.

minimal UI - things should be out of the way of drawing where possible.

should have a save format that preverves both palletization and layers, while also being able to export to common image formats.

# Usage Goals

minxel should be planned as a cross-platform app/plugin that can be used in other projects. I want to make it a central part of a note-taking app, but also might want to revive the oekaki concept or other things. I want it to be something that con be included in those projects but worked on and updated separately.

UI in particular should be highly flexible, as I want it to work on web, desktop, tablets, even very small platforms like phones (and I like small phones).

# Tech Stack

Rust core (`crates/`, compiled to WASM) + TypeScript for input, rendering and UI (`packages/`, `apps/`). Decisions and reasoning live in `docs/architecture.md`; setup and scripts in `README.md`. Run `pnpm check` before calling work done; it runs everything CI does.

# Working with Claude

I'm letting you mostly take the wheel on this one, but I would appreciate explanations as you go. over-comment new code, I'll want to explore the project to learn about how it's being put together. I may trim comments as I go where I think I understand things or otherwise want to make things more minimal/organized.

# Work Process

we will set up a git repo that publishes to an organization of which I am an owner

once we've set up the basic project, feature implementation will proceed roughly along this workflow:

- branch off new feature
- iterate and implement
- once I've tested the new version to my satisfaction, I will do an initial approval
- then you spin up a new agent for a full review before the PR. This agent should audit updates for the following:
  - SWE best practices, design patterns, ownership & contracts & boundaries,
  - performance, maintainability, extensibility and scaleability, as well as if they are as small as is reasonable while accomplishing their goals and being safe.
  - If applicable, it should also audit that the PR fits the existing design and boundaries
- before delivering a review, have a fresh blind sub-agent, given only the PR or work, touched code or comments (no reasoning), check each comment is correct and doesn't overstep; fix, downgrade, or drop what fails
- We might have to cycle the review process a few times, but once we're sure everything is working, we merge in and then start work on the next feature.
