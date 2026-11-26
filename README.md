# Durable Workflow Orchestration Engine

A durable backend workflow orchestration service built with **Node.js, TypeScript, Express, PostgreSQL, Prisma, and Docker**.

Applications submit multi-step DAG workflows, and separate background worker processes claim tasks transactionally from PostgreSQL, execute allowlisted handlers, retry transient failures with exponential backoff + jitter, and recover unfinished work after process crashes or restarts.

## Current Milestone Status

- **M1 — Foundation** *(In Progress)*: Project setup, strict TypeScript, Express API shell, structured JSON logging, centralized error middleware, Zod workflow schema validation (including cycle detection), explicit state-transition specification, Prisma schema, and Docker Compose PostgreSQL setup.
- **M2–M7**: Planned sequentially per the engineering blueprint.

## Tech Stack

- **Runtime:** Node.js (v22+)
- **Language:** TypeScript (strict mode)
- **API:** Express.js + Zod runtime validation
- **Database & ORM:** PostgreSQL 16 + Prisma ORM
- **Testing:** Vitest + Supertest
- **Local Infrastructure:** Docker Compose

## Quick Start (Local Development)

1. **Copy environment variables**
   ```bash
   cp .env.example .env
   ```

2. **Install dependencies**
   ```bash
   npm install
   ```

3. **Start PostgreSQL with Docker Compose**
   ```bash
   docker compose up -d
   ```

4. **Run Prisma migrations & generate client**
   ```bash
   npm run prisma:generate
   npm run prisma:migrate
   ```

5. **Start the API server**
   ```bash
   npm run dev
   ```

6. **Verify health & run tests**
   ```bash
   curl http://localhost:3000/health
   npm test
   npm run typecheck
   npm run lint
   ```

## Documentation

- [State-Transition Specification](docs/state-machine.md)
