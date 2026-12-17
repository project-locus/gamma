![Gamma logo](./gamma.png)

# Gamma

Gamma is a WIP comprehensive game library written in pure javascript, making use of Web APIs such as WebGL2 and Web Audio.

- 🔥 Designed to be performant and light
- Supports 3D rendering & custom shaders via GLSL
- Simple API that feels like `Canvas2D`
- 📖 Permissive license

Gamma has two primary goals to set itself apart from existing graphics/multimedia libraries:
- Provide a high-level interface at a low-level performance
- First-class support for incredibly general implementations of constructs such as text rendering or accessibility, which lets you do much more than other solutions such as Unity or HTML without reinventing the wheel.


# Simple example
```html
<canvas id="canvas"></canvas>
<script type="module">
	// WebGL2. For the experimental WebGPU backend, use monolith-webgpu.min.js instead
	// To draw on the CPU, use monolith-tileshader.min.js instead (see TILESHADER.md, also for Node.js)
	import "path/to/gamma/min/monolith.min.js"
	// Load and import Gamma globally
	await Gamma(document.getElementById('canvas'), globalThis)
	// Load Gamma extensions
	Gamma.font(globalThis)

	const cat = await Texture.from('./cat.png')

	loop(() => {
		// Runs every frame

		// Resize canvas if needed
		const width = innerWidth * devicePixelRatio, height = innerHeight * devicePixelRatio
		if(width != canvas.width || height != canvas.height){
			setSize(width, height)
		}
		canvas.style.transform = `scale(${1 / devicePixelRatio})`

		// Rendering logic

		// Default transform puts the entire canvas surface at (0,0)-(1,1)
		ctx.translate(0.5, 0.5)
		ctx.scale(1 / width, 1 / height)

		const catSize = height*0.5
		ctx.scale(catSize)
		ctx.rotate(t)
		ctx.drawRect(-0.5, -0.5, 1, 1, cat)
	})
</script>
```

# Status

Version: 0.135.4

Gamma is well into development, with approximately 6,000 lines of code and a 160KB minified build, however, many key features are yet to be implemented. Keep an eye out!

### Gamma
- 2D and 3D support
- Custom geometries (models)
- Custom GLSL shaders
- Creating and manipulating Textures of any format
- Custom blend modes and draw masks
- Render to texture, including MRT
- Access to stencil/depth buffer for more complex drawing techniques
- Greedy sprite batching
- Platform-specific workarounds

### Gamma.font
- SDF/MSDF rendering, see [Chlumksy's tool](https://github.com/Chlumsky/msdf-atlas-gen) based on his amazing work on the [MSDF rendering technique](https://github.com/Chlumsky/msdfgen/files/3050967/thesis.pdf)
- Text-breaking and text-measuring algorithm for rich text involving multiple styles
- Support for directly manipulating font glyphs and font kerning

### Gamma.input
- Mouse and keyboard input, exposed in both an event-based and query-based interface
- Touch, stylus and gamepad (e.g controller) input
- Recursive, highly manipulable and relatively _novel_ event propagation system
- Gyroscope/accelerometer input
- **TODO** Microphone input

### Gamma.gui
- Hierarchical GUI library with strong interoperability with low level rendering techniques
- Conditional rerendering for performance / energy efficiency
- `ParticleContainer` for quick particle effects
- Textfield inputs with accessibility (both single- and multi-line, making use of `Gamma.font`)
- **TODO** Prebuilt buttons, sliders, etc... with accessibility

### Gamma.wave
This extension is planned but development has not yet been started. It will add support for importing, playing, mixing, and procedurally generating audio.

### Gamma utils
- Misc. useful JS utilities relevant for graphical applications
- Capturing screenshots/screen recordings
- Downloading files
- Buffer serialization library for networking or savedata
- **TODO** Local DB store
- **TODO** Spatial indexing in 2D or 3D
- And likely more...