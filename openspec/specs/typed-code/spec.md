# typed-code Specification

## Purpose

Define how much the code that ships says about its own values. The control plane is compiled
(`runtime-configuration`, "The control plane image is one compiled program"): what the compiler knows of
a value decides both what it can refuse at build time and how fast the code it writes is. An `any`
switches both off for everything the value touches.

## Requirements

### Requirement: What ships has no untyped value

The control plane, `shared/`, the scripts compiled into the control plane and the interface SHALL NOT
contain an explicit `any` or a comment that switches the type checker off.

#### Scenario: An untyped value is written

- WHEN an `any` annotation, cast, type argument or default is added to code that ships
- THEN `test/typed-code.test.ts`, or `ui/test/hygiene.test.ts` for the interface, SHALL fail and name the
  file and the line

### Requirement: Data from outside is unknown until it is looked at

A value the program did not make SHALL have the type `unknown` where it enters the control plane:
`JSON.parse`, the JSON body of a request or an answer, and the elements of an array found at run time.

#### Scenario: A parsed value is used without a look

- GIVEN `control-plane/types/outside-data.d.ts`, which gives those functions that type
- WHEN code reads a field of a parsed value without checking it or naming the type it expects
- THEN `bun run typecheck` SHALL fail
- AND the reason SHALL be that TypeScript's own declarations answer `any` there, which lets every
  mistake about another system's answer through to the first request that meets it

#### Scenario: Tests and tools read what they please

- WHEN tests, the lab's tools or the measuring scripts read an answer
- THEN they SHALL be checked with TypeScript's own declarations, because they do not ship

### Requirement: A type error stops the image

The image build SHALL compile the control plane with its type check on.

#### Scenario: Code with a type error reaches the build

- WHEN `docker/control-plane.Dockerfile` is built from it
- THEN the build SHALL fail and SHALL NOT produce an image
