# Anime pilot

A port of [anime-pilot](https://github.com/andrewtdiz/anime-pilot) by Andrew DiZenzo to Bloody. Blood code builds her body, clothes, hair, skeleton and clips when the program starts. WGSL paints her. The only asset files are the two sheets of small prints on her coat and trousers. They come from the original, under the MIT licence in `LICENSE`.

Run these from the root of the repository, because the program reads `games/anime_pilot/assets/textures` relative to it.

```sh
blood build anime_pilot.main -o target/anime_pilot
target/anime_pilot studio target/anime_pilot_renders
target/anime_pilot view
```

`studio` writes twelve PNG files and prints the number of wgpu errors. `view` opens a window: the left and right arrows change her pace, dragging turns the view, and Escape closes it.

## Where things are

- `pilot.blood` puts her together from `torso`, `trousers`, `belt`, `holster`, `pads`, `boots`, `coat`, `hands`, `harness`, `head` and `hair`. `form.blood` and `sculpt.blood` hold the modelling tools.
- `rig.blood` lays out the bones. `poser.blood` bends them to a pose, and `idle.blood`, `gaits.blood` and `gait.blood` make the clips.
- `motion.blood` runs each frame: the clips through `anim.AnimStateMachine`, then `knees.blood`, then `springs.blood` for hair and coat.
- `toon.blood` is the shader all parts share. `paint_*.blood` draws each part, and `face.blood` holds the curves of her face and her blinking.
- `stage.blood` draws a frame through `gpu_api.Gpu`: a shadow map, then the paint and outline of each part.
