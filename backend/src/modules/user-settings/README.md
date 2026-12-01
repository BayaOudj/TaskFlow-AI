# User availability contract

`GET` and `PATCH /api/v1/users/me/availability` use the authenticated JWT subject; callers cannot provide a user ID.

The Prisma `User` default remains **480** minutes because the BE-006 brief and existing project contract disagree on **240 vs 480**. Registration retains BE-002's inclusive **0–1440** range, while availability updates retain BE-006's **1–1440** range. These differences are deliberately preserved until the team approves a single contract.
