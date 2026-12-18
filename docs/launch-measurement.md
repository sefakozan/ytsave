# Measuring the 3.1.2 launch

Run the report from the repository root each week.

```bash
node scripts/download-report.mjs
```

The report compares four full seven-day periods ending December 17, 2026 with four full periods starting December 19. December 18 is excluded because several versions shipped that day. The last period ends January 15, 2027. An incomplete week stays out of the average.

Alongside the download count, review [new GitHub issues](https://github.com/sefakozan/ytsave/issues?q=is%3Aissue+sort%3Acreated-desc) for installation, shell path, YouTube access, and conversion failures. Record the CLI version, Node.js version, operating system, and command when a report supplies them. Treat any reported change in downloads as an observation across all versions.
