# Crewmunk

[Lire en français](README.fr.md)

**Improve the app your team already uses.** A colleague selects two photos for a customer and loses the first selection. She shows the team the screen. A developer prepares a change, a colleague tries it, and the person responsible for the business decision can accept the exact version they tried.

[See the before and after](site/public/index.html#demo). In the original gallery, choosing *Côte* clears *Sommet*. In the corrected gallery, both remain selected and one button clears them together. The reset button came from a second round of feedback.

## Try the gallery with a teammate

Open [the original gallery](quality/e5/gallery/base.html) and choose *Sommet*, then *Côte*. Ask a teammate to repeat those steps in [the corrected gallery](quality/e6/gallery/candidate.html). Use Tab to reach **Réinitialiser la sélection** and press Enter. Both boxes should clear. The screens are in French. The files run locally in a browser with synthetic data and hand-built versions. No account or paid service is required.

To start your own copy of the original gallery on macOS or Linux, use Node 26.14.0 and Git in a directory you own. Run these commands from the root of this preview. Choose a new destination.

```sh
node quality/e9/create-exercise-repository.mjs ./photo-exercise
git -C ./photo-exercise rev-parse HEAD
```

The original commit is `77ee2cbed7602d9e39ec21058e5a448783ba710d`. Open `photo-exercise/index.html` to reproduce the first selection. The corrected file above shows the result of the exercise.

Crewmunk also supports starting a project from an idea. The installed three-person pilot, real AI-generated candidate and cost comparison are still awaiting qualification. This private preview covers the gallery exercise. [Contribution guide](CONTRIBUTING.md) · [Private pilot support](SECURITY.md)

## License

Crewmunk is licensed under the [Apache License 2.0](LICENSE). Copyright 2026 Trium Tech. The fonts keep their own SIL Open Font License 1.1, and the desktop packages embed third-party programs under their own licences. See [NOTICE](NOTICE).
