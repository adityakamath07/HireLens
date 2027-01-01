# HireLens

**Look beyond the résumé.** HireLens helps interviewers explore a candidate's public GitHub profile and get a clearer view of the projects behind it.

## How to use HireLens

Use this link: https://hirelenses.vercel.app/
OR
1. Enter a GitHub username or a link to a GitHub profile or repository.
2. Review the profile details and browse the public repository cards.
3. Open any repository to inspect its source and decide for yourself what the project demonstrates.
4. Review public profile links, certificate references, and contact details when available.

## Understanding the analysis

HireLens groups repositories using visible project signals, including source files, documentation, usage instructions, licenses, and project links. These signals can miss context, so a repository marked as incomplete may still be finished.

The AI coding score is a heuristic based on patterns in sampled source files. It is not a reliable way to prove who wrote code or whether AI was used. A low score does not mean that a project was written without AI, and a high score should not be treated as proof of AI authorship.

Certificate references are links or mentions found in public GitHub documentation. HireLens does not verify that a certificate is authentic. LinkedIn links may lead to profiles that are private, unavailable, or require sign-in. Email is shown only when it is publicly available through GitHub profile data or a public profile README.

## Privacy and availability

HireLens reads public GitHub profile and repository information. It does not need access to private repositories. GitHub limits unauthenticated API requests, so searches can temporarily stop when that limit is reached; try again after the limit resets.

HireLens is intended to help guide a conversation. Use the linked repositories and their evidence when evaluating a candidate rather than relying on the automated labels alone.
